import { Resvg, initWasm } from '@resvg/resvg-wasm';
import resvgWasm from '@resvg/resvg-wasm/index_bg.wasm';

import abrilfatfaceFont from './AbrilFatface-Regular.ttf';
import berfshireFont from './BerkshireSwash-Regular.ttf';
import interFont from './InterVariable.ttf';

const fonts = {
	'Abril Fatface': abrilfatfaceFont,
	'Berkshire Swash': berfshireFont,
	'Inter': interFont,
};

const normalFont = 'Inter';
const titleFont = 'Abril Fatface';
const authorFont = 'Berkshire Swash';

interface Env {
	READER_STATE?: KVNamespace;
}

interface ExitRecord {
	book: string;
	percent: string;
	endPercent: string;
	ts: string;
	exitedAt: string;
}

interface StoredReaderState {
	book: string;
	percent: string;
	endPercent: string;
	ts: string;
	updatedAt: string;
	coverBookKey?: string;
	lastCoverDataUri?: string;
	lastRenderedKey?: string;
	recentExits: ExitRecord[];
}

const WIDTH = 480;
const HEIGHT = 800;
const ROW_BYTES = WIDTH / 8;
const STATE_KEY = 'latest_reader_state';
const MAX_RECENT_EXITS = 5;
const COVER_TIMEOUT_MS1 = 5000;
const COVER_TIMEOUT_MS2 = 10000;
const MAX_CACHED_COVER_CHARS = 1_500_000;

const fontBuffers = [
	new Uint8Array(fonts[normalFont]),
	new Uint8Array(fonts[titleFont]),
	new Uint8Array(fonts[authorFont]),
];

// 2x2 Bayer ordered dithering thresholds (4 gray steps, fine micro-pattern)
const BAYER_2X2 = [
	[32, 160],
	[224, 96],
];

// 4x4 Bayer ordered dithering thresholds (16 gray steps)
const BAYER_4X4 = [
	[16, 136, 46, 166],
	[196, 76, 226, 106],
	[58, 178, 28, 148],
	[238, 118, 208, 88],
];

// 8x8 Bayer ordered dithering thresholds (64 gray steps, smoother shading, larger grid)
const BAYER_8X8 = [
	[2, 130, 34, 162, 10, 138, 42, 170],
	[194, 66, 226, 98, 202, 74, 234, 106],
	[50, 178, 18, 146, 58, 186, 26, 154],
	[242, 114, 210, 82, 250, 122, 218, 90],
	[14, 142, 46, 174, 6, 134, 38, 166],
	[206, 78, 238, 110, 198, 70, 230, 102],
	[62, 190, 30, 158, 54, 182, 22, 150],
	[254, 126, 222, 94, 246, 118, 214, 86],
];

let wasmReady: Promise<void> | undefined;
let memoryStateFallback: StoredReaderState | null = null;

function initializeWasm(): Promise<void> {
	wasmReady ??= initWasm(resvgWasm);
	return wasmReady;
}

function cleanTemplateValue(value: string | undefined | null): string {
	if (typeof value !== 'string') return '';
	const trimmed = value.trim();
	if (!trimmed) return '';
	if (/^\{[a-zA-Z0-9_.-]+\}$/.test(trimmed)) return '';
	return trimmed;
}

function parsePercentValue(raw: string): number | null {
	const cleaned = cleanTemplateValue(raw).replace(/%$/, '').trim();
	if (!cleaned) return null;
	const num = Number(cleaned);
	if (!Number.isFinite(num)) return null;
	return Math.max(0, Math.min(100, num));
}

function resolveDisplayPercent(rawPercent: string, rawEndPercent: string): number | null {
	const p = parsePercentValue(rawPercent);
	const endP = parsePercentValue(rawEndPercent);
	if (endP !== null && endP >= 100) return 100;
	if (p !== null) return p;
	if (endP !== null) return endP;
	return null;
}

function escapeXml(value: string): string {
	return value.replace(/[&<>'"]/g, (ch) => {
		const map: Record<string, string> = {
			'&': '&amp;',
			'<': '&lt;',
			'>': '&gt;',
			"'": '&apos;',
			'"': '&quot;',
		};
		return map[ch];
	});
}

function getOrdinalSuffix(day: number): string {
	if (day >= 11 && day <= 13) return 'th';
	switch (day % 10) {
		case 1:
			return 'st';
		case 2:
			return 'nd';
		case 3:
			return 'rd';
		default:
			return 'th';
	}
}

function formatPrettyDateTime(date: Date, timeZone: string): { dateStr: string; timeStr: string } {
	let tz = timeZone;
	try {
		new Intl.DateTimeFormat('en-US', { timeZone: tz });
	} catch {
		tz = 'UTC';
	}

	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone: tz,
		weekday: 'long',
		month: 'long',
		day: 'numeric',
		year: 'numeric',
	}).formatToParts(date);

	const weekday = parts.find((p) => p.type === 'weekday')?.value ?? '';
	const month = parts.find((p) => p.type === 'month')?.value ?? '';
	const dayNum = Number(parts.find((p) => p.type === 'day')?.value ?? '1');
	const year = parts.find((p) => p.type === 'year')?.value ?? '';

	const timeStr = new Intl.DateTimeFormat('en-US', {
		timeZone: tz,
		hour: 'numeric',
		minute: '2-digit',
		hour12: true,
	}).format(date);

	return {
		dateStr: `${weekday}, ${month} ${dayNum}${getOrdinalSuffix(dayNum)}, ${year}`,
		timeStr: `Updated ${timeStr}`,
	};
}

const JUNK_FOLDERS = new Set([
	'books',
	'book',
	'ebook',
	'ebooks',
	'library',
	'calibre',
	'downloads',
	'download',
	'new',
	'unsorted',
	'misc',
	'other',
	'fiction',
	'nonfiction',
	'fantasy',
	'scifi',
	'sci-fi',
	'tmp',
	'temp',
	'read',
	'unread',
	'reading',
]);

const NOISE_TAGS_REGEX =
	/\b(epub|mobi|azw3?|pdf|retail|scan|v\d+|vol\.?\s*\d+|book\s*\d+|unabridged|fixed\s*layout)\b/gi;

function cleanExtension(filename: string): string {
	return filename.replace(/\.(epub|mobi|azw3|azw|pdf|fb2|djvu|cbz|cbr|txt|rtf)$/i, '').trim();
}

function stripLeadingIndex(text: string): string {
	return text
		.replace(/^\s*[\[(]?\d{4}[\])]?\s*[-–—:]?\s*/g, '')
		.replace(/^\s*[\[(]?\d{1,3}(?:\.\d+)?[\])]?\s*[-–—:.]?\s*/g, '')
		.trim();
}

function extractBracketNotes(text: string): { cleaned: string; notes: string[] } {
	const notes: string[] = [];
	const stripped = text.replace(/(\([^)]*\)|\[[^\]]*\])/g, (_, match: string) => {
		notes.push(match.slice(1, -1).trim());
		return ' ';
	});
	return {
		cleaned: stripped.replace(/\s+/g, ' ').trim(),
		notes,
	};
}

function normalizeInvertedName(name: string): string {
	const trimmed = name.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
	if (!trimmed.includes(',')) return trimmed;
	if (/\b(and|et al\.?)\b|&/i.test(trimmed)) return trimmed;

	const parts = trimmed
		.split(',')
		.map((p) => p.trim())
		.filter(Boolean);

	if (parts.length === 2 && parts[0].split(/\s+/).length <= 2 && parts[1].split(/\s+/).length <= 3) {
		return `${parts[1]} ${parts[0]}`;
	}
	return trimmed;
}

function looksLikeSeriesFolder(segment: string): boolean {
	const trimmed = segment.replace(/_/g, ' ').trim();
	return /^(\d+\s*[.):-]\s*|(?:book|vol\.?|volume|series)\s*\d*\b)/i.test(trimmed);
}

function looksLikePersonName(str: string, allowSingleSurname = false): boolean {
	const cleaned = normalizeInvertedName(str)
		.replace(/[^a-zA-Z.'\-\s]/g, '')
		.trim();
	const words = cleaned.split(/\s+/).filter(Boolean);

	if (allowSingleSurname && words.length === 1) {
		return /^[A-Z][a-zA-Z.'-]{2,}$/.test(words[0]);
	}

	if (words.length < 2 || words.length > 4) return false;

	const lowerWords = words.map((w) => w.toLowerCase());
	if (['the', 'a', 'an', 'of', 'and', 'in', 'on', 'to', 'for'].some((w) => lowerWords.includes(w))) {
		return false;
	}

	return words.every((w) => /^[A-Z][a-zA-Z.'-]*$/.test(w));
}

function isMeaningfulFolder(segment: string): boolean {
	const cleaned = segment.replace(/_/g, ' ').trim();
	const lower = cleaned.toLowerCase();
	if (!lower || lower.length <= 1) return false;
	if (/^\d+$/.test(lower)) return false;
	if (JUNK_FOLDERS.has(lower)) return false;
	return true;
}

function normalizePhraseForCompare(str: string): string {
	return normalizeInvertedName(str.replace(/_/g, ' '))
		.toLowerCase()
		.replace(/[^a-z0-9\s]/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function escapeRegExp(str: string): string {
	return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extractSharedFolderAuthor(
	withoutNoise: string,
	dirSegments: string[],
): { author: string; remainingTitle: string } | null {
	const normFile = ` ${normalizePhraseForCompare(withoutNoise)} `;
	if (!normFile.trim()) return null;

	for (let i = dirSegments.length - 1; i >= 0; i--) {
		const rawSeg = dirSegments[i].replace(/_/g, ' ').trim();
		if (looksLikeSeriesFolder(rawSeg)) continue;

		const normalizedSeg = normalizeInvertedName(rawSeg);
		const normSeg = normalizePhraseForCompare(normalizedSeg);
		if (!normSeg) continue;

		if (normFile.includes(` ${normSeg} `)) {
			const stripped = withoutNoise
				.replace(new RegExp(escapeRegExp(normalizedSeg), 'i'), ' ')
				.replace(new RegExp(escapeRegExp(rawSeg), 'i'), ' ')
				.replace(/\s*[-–—|]\s*/g, ' ')
				.replace(/\s+/g, ' ')
				.trim();

			return {
				author: normalizedSeg,
				remainingTitle: stripLeadingIndex(stripped),
			};
		}

		const segTokens = normSeg.split(' ').filter((w) => w.length >= 4);
		for (const token of segTokens) {
			if (normFile.includes(` ${token} `)) {
				const stripped = withoutNoise
					.replace(new RegExp(`\\b${escapeRegExp(token)}\\b`, 'i'), ' ')
					.replace(/\s*[-–—|]\s*/g, ' ')
					.replace(/\s+/g, ' ')
					.trim();

				return {
					author: normalizedSeg,
					remainingTitle: stripLeadingIndex(stripped),
				};
			}
		}
	}

	return null;
}

function parseBookPath(rawBook: string): { title: string; author: string } {
	const cleanedBook = cleanTemplateValue(rawBook);
	if (!cleanedBook) {
		return { title: 'No Book Open', author: '' };
	}

	const normalizedPath = cleanedBook.replace(/\\/g, '/').trim();
	const segments = normalizedPath.split('/').filter(Boolean);
	const rawFile = segments[segments.length - 1] ?? normalizedPath;
	const dirSegments = segments.slice(0, -1).filter(isMeaningfulFolder);

	const withoutExt = cleanExtension(rawFile).replace(/_/g, ' ');
	const { cleaned: withoutBrackets } = extractBracketNotes(withoutExt);
	const withoutNoise = withoutBrackets.replace(NOISE_TAGS_REGEX, ' ').replace(/\s+/g, ' ').trim();

	let author = '';
	let title = stripLeadingIndex(withoutNoise);

	const sharedAuthor = extractSharedFolderAuthor(withoutNoise, dirSegments);
	if (sharedAuthor) {
		author = sharedAuthor.author;
		title = sharedAuthor.remainingTitle || stripLeadingIndex(withoutNoise);
	}

	const dashSplit = withoutNoise.split(/\s*[-–—]\s*|\s+-/);
	if (dashSplit.length >= 2) {
		const left = stripLeadingIndex(dashSplit[0]);
		const right = stripLeadingIndex(dashSplit.slice(1).join(' - '));
		const leftIsName = looksLikePersonName(left, false);
		const rightIsName = looksLikePersonName(right, true);

		const folderAuthor = dirSegments
			.map((s) => normalizeInvertedName(s.replace(/_/g, ' ').trim()))
			.find((s) => !looksLikeSeriesFolder(s));

		const normLeft = normalizePhraseForCompare(left);
		const normRight = normalizePhraseForCompare(right);
		const folderLower = folderAuthor ? normalizePhraseForCompare(folderAuthor) : '';

		if (rightIsName && !leftIsName) {
			title = left;
			author = author || normalizeInvertedName(right);
		} else if (leftIsName && !rightIsName) {
			author = author || normalizeInvertedName(left);
			title = right;
		} else if (leftIsName && rightIsName) {
			if (folderLower && normLeft === folderLower && normRight !== folderLower) {
				author = normalizeInvertedName(left);
				title = right;
			} else if (folderLower && normRight === folderLower && normLeft !== folderLower) {
				title = left;
				author = normalizeInvertedName(right);
			} else {
				const leftHasTitlePunctuation = /[:?!]/.test(left);
				const rightHasTitlePunctuation = /[:?!]/.test(right);

				if (leftHasTitlePunctuation && !rightHasTitlePunctuation) {
					title = left;
					author = author || normalizeInvertedName(right);
				} else if (rightHasTitlePunctuation && !leftHasTitlePunctuation) {
					author = author || normalizeInvertedName(left);
					title = right;
				} else {
					author = author || normalizeInvertedName(left);
					title = right;
				}
			}
		}
	}

	if (!author && dirSegments.length > 0) {
		for (let i = dirSegments.length - 1; i >= 0; i--) {
			const candidateSeg = dirSegments[i].replace(/_/g, ' ').trim();
			if (looksLikeSeriesFolder(candidateSeg)) continue;

			if (looksLikePersonName(candidateSeg, false) || candidateSeg.includes(',')) {
				author = normalizeInvertedName(candidateSeg);
				break;
			}
		}

		if (!author) {
			for (let i = dirSegments.length - 1; i >= 0; i--) {
				const candidateSeg = dirSegments[i].replace(/_/g, ' ').trim();
				if (looksLikeSeriesFolder(candidateSeg)) continue;
				author = normalizeInvertedName(candidateSeg);
				break;
			}
		}
	}

	if (!author && title) {
		const words = title.split(/\s+/);
		if (words.length >= 4) {
			const firstTwo = `${words[0]} ${words[1]}`;
			const lastTwo = `${words[words.length - 2]} ${words[words.length - 1]}`;
			if (looksLikePersonName(firstTwo, false)) {
				author = firstTwo;
				title = stripLeadingIndex(words.slice(2).join(' '));
			} else if (looksLikePersonName(lastTwo, false)) {
				author = lastTwo;
				title = stripLeadingIndex(words.slice(0, -2).join(' '));
			}
		}
	}

	return {
		title: title || 'Untitled',
		author: author || 'Unknown Author',
	};
}

function wrapText(text: string, maxCharsPerLine: number, maxLines: number): string[] {
	const words = text.split(/\s+/).filter(Boolean);
	const lines: string[] = [];
	let current = '';

	for (const word of words) {
		const candidate = current ? `${current} ${word}` : word;
		if (candidate.length <= maxCharsPerLine) {
			current = candidate;
		} else {
			if (current) lines.push(current);
			current = word.length > maxCharsPerLine ? `${word.slice(0, maxCharsPerLine - 1)}…` : word;
			if (lines.length === maxLines) break;
		}
	}
	if (current && lines.length < maxLines) {
		lines.push(current);
	}
	return lines;
}

function getProgressCaption(percent: number): string {
	if (percent >= 98) return 'Finished';
	if (percent >= 75) return 'Nearly there';
	if (percent >= 50) return 'Past halfway';
	if (percent >= 15) return 'In progress';
	return 'Just started';
}

async function fetchWithTimeout(input: RequestInfo | URL, init: RequestInit, timeoutMs: number): Promise<Response> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		return await fetch(input, { ...init, signal: controller.signal });
	} finally {
		clearTimeout(timer);
	}
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize) as unknown as number[]);
	}
	return btoa(binary);
}

interface CoverFetchResult {
	coverDataUri: string | null;
	coverStatus: string | null;
	fromCache: boolean;
	blackCover: boolean;
}

async function fetchBookCoverDataUri(
	title: string,
	author: string,
	cachedBookKey?: string,
	cachedCoverUri?: string,
): Promise<CoverFetchResult> {
	const coverStartMs = Date.now();
	if (!title || title === 'No Book Open') {
		return { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: false };
	}

	const bookKey = `${title.toLowerCase().trim()}|||${(author || '').toLowerCase().trim()}`;
	if (cachedCoverUri && cachedBookKey === bookKey) {
		console.log('[cover] cache hit', { bookKey, elapsedMs: Date.now() - coverStartMs });
		return { coverDataUri: cachedCoverUri, coverStatus: null, fromCache: true, blackCover: false };
	}

	let searchMs = 0;
	let imageMs = 0;

	try {
		const searchUrl = new URL('https://openlibrary.org/search.json');
		searchUrl.searchParams.set('title', title);
		if (author && author !== 'Unknown Author') {
			searchUrl.searchParams.set('author', author);
		}
		searchUrl.searchParams.set('limit', '1');

		const searchStartMs = Date.now();
		console.log('[cover] search start', { title, author, timeoutMs: COVER_TIMEOUT_MS1 });
		const searchRes = await fetchWithTimeout(
			searchUrl,
			{ headers: { Accept: 'application/json' } },
			COVER_TIMEOUT_MS1,
		);
		searchMs = Date.now() - searchStartMs;
		console.log('[cover] search done', { title, author, status: searchRes.status, searchMs });

		if (!searchRes.ok) {
			console.warn('[cover] search failed', { title, author, status: searchRes.status, searchMs });
			return { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: true };
		}

		const searchData = (await searchRes.json()) as {
			docs?: Array<{ cover_i?: number }>;
		};
		const coverId = searchData.docs?.[0]?.cover_i;
		if (!coverId) {
			console.warn('[cover] no cover_i found', { title, author, searchMs });
			return { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: true };
		}

		const imgStartMs = Date.now();
		console.log('[cover] image fetch start', { title, author, coverId, timeoutMs: COVER_TIMEOUT_MS2 });
		const imgRes = await fetchWithTimeout(
			`https://covers.openlibrary.org/b/id/${coverId}-M.jpg`,
			{},
			COVER_TIMEOUT_MS2,
		);
		imageMs = Date.now() - imgStartMs;
		console.log('[cover] image fetch done', { title, author, coverId, status: imgRes.status, imageMs });

		if (!imgRes.ok) {
			console.warn('[cover] image fetch failed', {
				title,
				author,
				coverId,
				status: imgRes.status,
				searchMs,
				imageMs,
			});
			return { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: true };
		}

		const encodeStartMs = Date.now();
		const bytes = new Uint8Array(await imgRes.arrayBuffer());
		const dataUri = `data:image/jpeg;base64,${bytesToBase64(bytes)}`;
		const encodeMs = Date.now() - encodeStartMs;
		console.log('[cover] fetched cover', {
			title,
			author,
			coverId,
			bytes: bytes.length,
			searchMs,
			imageMs,
			encodeMs,
			totalCoverMs: Date.now() - coverStartMs,
		});
		return {
			coverDataUri: dataUri,
			coverStatus: null,
			fromCache: false,
			blackCover: false,
		};
	} catch (error) {
		console.warn('[cover] fetch threw error', {
			title,
			author,
			searchMs,
			imageMs,
			totalCoverMs: Date.now() - coverStartMs,
			error: error instanceof Error ? error.message : String(error),
		});
		return { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: true };
	}
}

interface ScreenPayload {
	dateStr: string;
	timeStr: string;
	bookTitle: string;
	bookAuthor: string;
	percent: number | null;
	coverDataUri: string | null;
	coverStatus: string | null;
	blackCover: boolean;
}

function buildTestScreenSvg(data: ScreenPayload): string {
	const margin = 32;
	const innerWidth = WIDTH - margin * 2;

	const authorY = 650;
	const progressLabelY = 700;
	const progressBarY = progressLabelY + 12;
	const progressBarHeight = 12;
	const footerLineY = 738;
	const footerTextY = 766;

	const bgColor = data.blackCover ? '#000000' : '#ffffff';
	const fgColor = data.blackCover ? '#ffffff' : '#000000';
	const barTrackColor = data.blackCover ? '#333333' : '#d4d4d4';
	const barFillColor = data.blackCover ? '#ffffff' : '#000000';

	const svgParts: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
		`<defs>`,
		`<linearGradient id="bottomFade" x1="0" y1="0" x2="0" y2="1">`,
		`<stop offset="0%" stop-color="#ffffff" stop-opacity="0"/>`,
		`<stop offset="50%" stop-color="#ffffff" stop-opacity="0"/>`,
		`<stop offset="68%" stop-color="#ffffff" stop-opacity=".25"/>`,
		`<stop offset="78%" stop-color="#ffffff" stop-opacity="0.55"/>`,
		`<stop offset="88%" stop-color="#ffffff" stop-opacity="0.92"/>`,
		`<stop offset="96%" stop-color="#ffffff" stop-opacity="1"/>`,
		`</linearGradient>`,
		`</defs>`,
		`<rect width="${WIDTH}" height="${HEIGHT}" fill="${bgColor}"/>`,
	];

	if (data.coverDataUri && !data.blackCover) {
		svgParts.push(
			`<image href="${data.coverDataUri}" x="0" y="0" width="${WIDTH}" height="${HEIGHT}" preserveAspectRatio="xMidYMid slice"/>`,
			`<rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="url(#bottomFade)"/>`,
		);
	}

	if (data.coverStatus) {
		svgParts.push(
			`<text x="${WIDTH - margin}" y="36" text-anchor="end" font-family="${normalFont}" font-size="12" font-weight="600" fill="${fgColor}">${escapeXml(data.coverStatus)}</text>`,
		);
	}

	const titleLines = wrapText(data.bookTitle, 13, 3);
	const titleFontSize = titleLines.some((l) => l.length > 10) ? 58 : 70;
	const titleLineHeight = titleFontSize + 6;
	const bottomTitleY = data.bookAuthor ? authorY - 34 : progressLabelY - 22;
	const firstTitleY = bottomTitleY - (titleLines.length - 1) * titleLineHeight;

	titleLines.forEach((line, index) => {
		const lineY = firstTitleY + index * titleLineHeight;
		svgParts.push(
			`<text x="${margin}" y="${lineY}" font-family="${titleFont}" font-size="${titleFontSize}" font-weight="400" fill="${fgColor}">${escapeXml(line)}</text>`,
		);
	});

	if (data.bookAuthor) {
		const authorText = wrapText(data.bookAuthor, 38, 1)[0] ?? data.bookAuthor;
		svgParts.push(
			`<text x="${margin}" y="${authorY}" font-family="${authorFont}" font-size="20" font-weight="600" fill="${fgColor}">${escapeXml(authorText)}</text>`,
		);
	}

	if (data.percent !== null && Number.isFinite(data.percent)) {
		const clamped = Math.max(0, Math.min(100, data.percent));
		const rounded = Math.round(clamped);
		const caption = getProgressCaption(rounded);
		const fillWidth = Math.round((innerWidth * clamped) / 100);

		svgParts.push(
			`<text x="${margin}" y="${progressLabelY}" font-family="${normalFont}" font-size="15" font-weight="700" fill="${fgColor}">${rounded}%</text>`,
			`<text x="${WIDTH - margin}" y="${progressLabelY}" text-anchor="end" font-family="${normalFont}" font-size="14" font-weight="500" fill="${fgColor}">${escapeXml(caption)}</text>`,
			`<rect x="${margin}" y="${progressBarY}" width="${innerWidth}" height="${progressBarHeight}" fill="${barTrackColor}"/>`,
		);
		if (fillWidth > 0) {
			svgParts.push(
				`<rect x="${margin}" y="${progressBarY}" width="${fillWidth}" height="${progressBarHeight}" fill="${barFillColor}"/>`,
			);
		}
	} else {
		svgParts.push(
			`<text x="${margin}" y="${progressBarY + 10}" font-family="${normalFont}" font-size="14" font-weight="500" fill="${fgColor}">${escapeXml('Progress will be shown on next sleep')}</text>`,
		);
	}

	svgParts.push(
		`<line x1="${margin}" y1="${footerLineY}" x2="${WIDTH - margin}" y2="${footerLineY}" stroke="${fgColor}" stroke-width="1.5"/>`,
		`<text x="${margin}" y="${footerTextY}" font-family="${normalFont}" font-size="14" font-weight="700" fill="${fgColor}">${escapeXml(data.dateStr)}</text>`,
		`<text x="${WIDTH - margin}" y="${footerTextY}" text-anchor="end" font-family="${normalFont}" font-size="13" font-weight="500" fill="${fgColor}">${escapeXml(data.timeStr)}</text>`,
	);

	svgParts.push(`</svg>`);
	return svgParts.join('');
}

function buildDebugScreenSvg(params: {
	method: string;
	path: string;
	timeStr: string;
	storedState: StoredReaderState | null;
	queryEntries: Array<[string, string]>;
	bodyEntries: Array<[string, string]>;
	rawBody: string;
	headerEntries: Array<[string, string]>;
}): string {
	const margin = 20;
	let y = 32;

	const svgParts: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
		`<rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>`,
		`<text x="${margin}" y="${y}" font-family="${titleFont}" font-size="18" font-weight="800" fill="#000000">SLEEP DEBUG (${escapeXml(params.method)} ${escapeXml(params.path)})</text>`,
	];
	y += 20;
	svgParts.push(
		`<text x="${margin}" y="${y}" font-family="${normalFont}" font-size="11" font-weight="600" fill="#000000">${escapeXml(params.timeStr)}</text>`,
	);
	y += 12;
	svgParts.push(
		`<line x1="${margin}" y1="${y}" x2="${WIDTH - margin}" y2="${y}" stroke="#000000" stroke-width="1.5"/>`,
	);
	y += 18;

	const appendLines = (lines: string[], fontSize: number, lineHeight: number) => {
		for (const line of lines) {
			if (y > HEIGHT - 14) return false;
			svgParts.push(
				`<text x="${margin}" y="${y}" font-family="${normalFont}" font-size="${fontSize}" font-weight="500" fill="#000000">${escapeXml(line)}</text>`,
			);
			y += lineHeight;
		}
		return true;
	};

	const renderSection = (title: string, rows: string[]) => {
		if (y > HEIGHT - 24) return;
		svgParts.push(
			`<text x="${margin}" y="${y}" font-family="${titleFont}" font-size="12" font-weight="800" fill="#000000" letter-spacing="0.8">${escapeXml(title)}</text>`,
		);
		y += 15;

		if (rows.length === 0) {
			appendLines(['(empty)'], 11, 14);
			y += 8;
			return;
		}

		for (const row of rows) {
			const wrapped = wrapText(row, 62, 3);
			if (!appendLines(wrapped, 11, 14)) break;
		}
		y += 8;
	};

	const stateRows = params.storedState
		? [
				`book: ${params.storedState.book || '(none)'}`,
				`percent: ${params.storedState.percent || '(none)'}`,
				`endPercent: ${params.storedState.endPercent || '(none)'}`,
				`ts: ${params.storedState.ts || '(none)'}`,
				`updatedAt: ${params.storedState.updatedAt || '(none)'}`,
				`hasCachedCover: ${params.storedState.lastCoverDataUri ? 'yes' : 'no'}`,
			]
		: ['(no stored state)'];

	const bodyRows =
		params.bodyEntries.length > 0
			? params.bodyEntries.map(([k, v]) => `${k}: ${v}`)
			: params.rawBody.trim()
				? [`raw: ${params.rawBody.trim()}`]
				: [];

	renderSection('STORED STATE', stateRows);
	renderSection('BODY CONTENT', bodyRows);
	renderSection(
		'QUERY PARAMS',
		params.queryEntries.map(([k, v]) => `${k}: ${v}`),
	);
	renderSection(
		'REQUEST HEADERS',
		params.headerEntries.map(([k, v]) => `${k}: ${v}`),
	);

	svgParts.push(`</svg>`);
	return svgParts.join('');
}

function createBmp(pixels: Uint8Array, width: number, height: number): ArrayBuffer {
	if (width !== WIDTH || height !== HEIGHT || pixels.length !== width * height * 4) {
		throw new Error(`Unexpected rendered image size: ${width}x${height}`);
	}

	const pixelDataSize = ROW_BYTES * height;
	const buffer = new ArrayBuffer(62 + pixelDataSize);
	const view = new DataView(buffer);
	const output = new Uint8Array(buffer, 62);

	view.setUint8(0, 0x42);
	view.setUint8(1, 0x4d);
	view.setUint32(2, buffer.byteLength, true);
	view.setUint32(10, 62, true);
	view.setUint32(14, 40, true);
	view.setInt32(18, width, true);
	view.setInt32(22, height, true);
	view.setUint16(26, 1, true);
	view.setUint16(28, 1, true);
	view.setUint32(46, 2, true);

	view.setUint8(54, 0);
	view.setUint8(55, 0);
	view.setUint8(56, 0);
	view.setUint8(57, 0);
	view.setUint8(58, 255);
	view.setUint8(59, 255);
	view.setUint8(60, 255);
	view.setUint8(61, 0);
	output.fill(0xff);

	// === BAYER DITHERING START (active: 4x4 Bayer matrix; swap matrix & mask to test 2x2 or 8x8) ===
	const matrix = BAYER_4X4;
	const mask = 3; // 1 for 2x2 (& 1), 3 for 4x4 (& 3), 7 for 8x8 (& 7)

	for (let y = 0; y < height; y++) {
		const rowOffset = y * width * 4;
		const outputRow = (height - 1 - y) * ROW_BYTES;
		const bayerRow = matrix[y & mask];

		for (let x = 0; x < width; x++) {
			const p = rowOffset + x * 4;
			const alpha = pixels[p + 3] / 255;
			const red = pixels[p] * alpha + 255 * (1 - alpha);
			const green = pixels[p + 1] * alpha + 255 * (1 - alpha);
			const blue = pixels[p + 2] * alpha + 255 * (1 - alpha);
			const lum = 0.299 * red + 0.587 * green + 0.114 * blue;

			if (lum < bayerRow[x & mask]) {
				output[outputRow + (x >> 3)] &= ~(0x80 >> (x & 7));
			}
		}
	}
	// === BAYER DITHERING END ===

	return buffer;
}

async function renderBmpFromSvg(svg: string): Promise<ArrayBuffer> {
	const renderStartMs = Date.now();
	const wasmStartMs = Date.now();
	await initializeWasm();
	const wasmMs = Date.now() - wasmStartMs;

	const svgRenderStartMs = Date.now();
	const renderer = new Resvg(svg, {
		background: '#ffffff',
		fitTo: { mode: 'original' },
		font: {
			defaultFontFamily: 'Inter',
			fontBuffers,
			loadSystemFonts: false,
			sansSerifFamily: 'Inter',
		},
	});
	const image = renderer.render();
	const svgRenderMs = Date.now() - svgRenderStartMs;

	try {
		const bmpStartMs = Date.now();
		const bmp = createBmp(image.pixels, image.width, image.height);
		const bmpMs = Date.now() - bmpStartMs;
		console.log('[render] timing', {
			wasmMs,
			svgRenderMs,
			bmpMs,
			totalRenderMs: Date.now() - renderStartMs,
		});
		return bmp;
	} finally {
		image.free();
		renderer.free();
	}
}

function formatNotFoundText(
	queryEntries: Array<[string, string]>,
	bodyEntries: Array<[string, string]>,
	headerEntries: Array<[string, string]>,
): string {
	const formatSection = (title: string, entries: Array<[string, string]>): string => {
		if (entries.length === 0) return `${title}\n(none)`;
		return `${title}\n${entries.map(([k, v]) => `${k}: ${v}`).join('\n')}`;
	};

	return [
		'Not found. Try /testscreen.bmp or /debug.bmp',
		'',
		formatSection('URL PARAMETERS', queryEntries),
		'',
		formatSection('REQUEST BODY', bodyEntries),
		'',
		formatSection('REQUEST HEADERS', headerEntries),
	].join('\n');
}

async function loadStoredReaderState(env: Env): Promise<StoredReaderState | null> {
	if (env.READER_STATE) {
		const raw = await env.READER_STATE.get(STATE_KEY);
		if (raw) {
			try {
				const parsed = JSON.parse(raw) as Partial<StoredReaderState>;
				return {
					book: parsed.book ?? '',
					percent: parsed.percent ?? '',
					endPercent: parsed.endPercent ?? '',
					ts: parsed.ts ?? '',
					updatedAt: parsed.updatedAt ?? '',
					coverBookKey: parsed.coverBookKey,
					lastCoverDataUri: parsed.lastCoverDataUri,
					lastRenderedKey: parsed.lastRenderedKey,
					recentExits: Array.isArray(parsed.recentExits) ? parsed.recentExits : [],
				};
			} catch {
				return null;
			}
		}
	}
	return memoryStateFallback;
}

async function saveStoredReaderState(env: Env, next: StoredReaderState): Promise<void> {
	memoryStateFallback = next;
	if (env.READER_STATE) {
		await env.READER_STATE.put(STATE_KEY, JSON.stringify(next));
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const reqStartMs = Date.now();
		const url = new URL(request.url);

		const queryEntries = Array.from(url.searchParams.entries());
		const bodyEntries: Array<[string, string]> = [];
		const bodyMap: Record<string, string> = {};
		let rawBody = '';
		let jsonParseFailed = false;

		if (request.method !== 'GET' && request.method !== 'HEAD') {
			rawBody = await request.text();
		}
		console.log('[payload]`', JSON.stringify({
			method: request.method,
			path: url.pathname,
			query: Object.fromEntries(url.searchParams.entries()),
			rawBody,
			randomId: Math.random().toString(36).slice(2, 8),
		}));
		if (rawBody.trim()) {
			try {
				const parsed = JSON.parse(rawBody);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					for (const [k, v] of Object.entries(parsed)) {
						const strVal = typeof v === 'object' ? JSON.stringify(v) : String(v);
						bodyEntries.push([k, strVal]);
						bodyMap[k] = strVal;
					}
				} else {
					bodyEntries.push(['raw', JSON.stringify(parsed)]);
				}
			} catch {
				jsonParseFailed = true;
				bodyEntries.push(['raw', rawBody.trim()]);
			}
		}

		const headerEntries = Array.from(request.headers.entries());
		const cfTimezone = (request.cf as { timezone?: string } | undefined)?.timezone;
		const tz = cleanTemplateValue(url.searchParams.get('tz')) || cfTimezone || 'UTC';
		const { dateStr, timeStr } = formatPrettyDateTime(new Date(), tz);

		if (url.pathname === '/state') {
			if (request.method === 'GET') {
				const current = await loadStoredReaderState(env);
				return new Response(JSON.stringify({ ok: true, state: current }), {
					status: 200,
					headers: {
						'Cache-Control': 'no-store',
						'Content-Type': 'application/json',
					},
				});
			}

			if (request.method !== 'POST') {
				return new Response('Method not allowed', {
					status: 405,
					headers: { 'Cache-Control': 'no-store' },
				});
			}

			if (jsonParseFailed) {
				return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), {
					status: 400,
					headers: {
						'Cache-Control': 'no-store',
						'Content-Type': 'application/json',
					},
				});
			}

			const existing = await loadStoredReaderState(env);
			const incomingBook = cleanTemplateValue(
				bodyMap.book ??
					bodyMap.path ??
					bodyMap.file ??
					bodyMap.epub ??
					bodyMap.current_book ??
					url.searchParams.get('book'),
			);
			const incomingPercent = cleanTemplateValue(
				bodyMap.percent ?? bodyMap.pct ?? bodyMap.progress ?? url.searchParams.get('percent'),
			);
			const incomingEndPercent = cleanTemplateValue(
				bodyMap.end_percent ?? bodyMap.endPercent ?? url.searchParams.get('end_percent'),
			);
			const incomingTs = cleanTemplateValue(bodyMap.ts ?? bodyMap.timestamp ?? url.searchParams.get('ts'));

			const prevBook = existing?.book ?? '';
			const bookChanged = Boolean(incomingBook && incomingBook !== prevBook);
			const nextBook = incomingBook || prevBook;

			const hasIncomingPercent = incomingPercent !== '';
			const hasIncomingEndPercent = incomingEndPercent !== '';

			const resolvedPercent = hasIncomingPercent
				? incomingPercent
				: bookChanged
					? ''
					: (existing?.percent ?? '');
			const resolvedEndPercent = hasIncomingEndPercent
				? incomingEndPercent
				: bookChanged
					? ''
					: (existing?.endPercent ?? '');

			const nowIso = new Date().toISOString();
			const history = [...(existing?.recentExits ?? [])];
			if (incomingBook || hasIncomingPercent || hasIncomingEndPercent) {
				history.unshift({
					book: nextBook,
					percent: resolvedPercent,
					endPercent: resolvedEndPercent,
					ts: incomingTs,
					exitedAt: nowIso,
				});
				if (history.length > MAX_RECENT_EXITS) {
					history.length = MAX_RECENT_EXITS;
				}
			}

			const merged: StoredReaderState = {
				book: nextBook,
				percent: resolvedPercent,
				endPercent: resolvedEndPercent,
				ts: incomingTs || existing?.ts || '',
				updatedAt: nowIso,
				coverBookKey: existing?.coverBookKey,
				lastCoverDataUri: existing?.lastCoverDataUri,
				lastRenderedKey: existing?.lastRenderedKey,
				recentExits: history,
			};

			await saveStoredReaderState(env, merged);
			return new Response(JSON.stringify({ ok: true, state: merged }), {
				status: 200,
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'application/json',
				},
			});
		}

		if (url.pathname === '/debug.bmp') {
			try {
				const storedState = await loadStoredReaderState(env);
				const svg = buildDebugScreenSvg({
					method: request.method,
					path: url.pathname,
					timeStr,
					storedState,
					queryEntries,
					bodyEntries,
					rawBody,
					headerEntries,
				});
				const bmp = await renderBmpFromSvg(svg);
				console.log('[debug.bmp] totalMs', Date.now() - reqStartMs);
				return new Response(bmp, {
					headers: {
						'Cache-Control': 'no-store',
						'Content-Type': 'image/bmp',
					},
				});
			} catch (error) {
				console.error('Debug screen generation failed', error);
				return new Response('Debug screen generation failed', {
					status: 502,
					headers: { 'Cache-Control': 'no-store' },
				});
			}
		}

		if (url.pathname !== '/testscreen.bmp') {
			return new Response(formatNotFoundText(queryEntries, bodyEntries, headerEntries), {
				status: 404,
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'text/plain; charset=utf-8',
				},
			});
		}

		try {
			const stored = await loadStoredReaderState(env);

			const directBook = cleanTemplateValue(
				bodyMap.book ??
					bodyMap.path ??
					bodyMap.file ??
					bodyMap.epub ??
					bodyMap.current_book ??
					url.searchParams.get('book'),
			);
			const effectiveBook = directBook || stored?.book || '';
			const parsedBook = parseBookPath(effectiveBook);

			const bookTitle =
				cleanTemplateValue(url.searchParams.get('title')) ||
				cleanTemplateValue(bodyMap.title) ||
				parsedBook.title;
			const bookAuthor =
				cleanTemplateValue(url.searchParams.get('author')) ||
				cleanTemplateValue(bodyMap.author) ||
				parsedBook.author;

			const directPercent = cleanTemplateValue(
				bodyMap.percent ?? bodyMap.pct ?? bodyMap.progress ?? url.searchParams.get('percent'),
			);
			const directEndPercent = cleanTemplateValue(
				bodyMap.end_percent ?? bodyMap.endPercent ?? url.searchParams.get('end_percent'),
			);
			const sameAsStoredBook = Boolean(effectiveBook && stored?.book && effectiveBook === stored.book);

			const effectivePercent =
				directPercent !== ''
					? directPercent
					: !directBook || sameAsStoredBook
						? (stored?.percent ?? '')
						: '';
			const effectiveEndPercent =
				directEndPercent !== ''
					? directEndPercent
					: !directBook || sameAsStoredBook
						? (stored?.endPercent ?? '')
						: '';

			const percent = resolveDisplayPercent(effectivePercent, effectiveEndPercent);

			// Return 503 so the e-reader keeps its existing /sleep.bmp when nothing changed.
			// Any change to book, percent, or end_percent is considered a change and forces a download.
			const forceDownload = cleanTemplateValue(url.searchParams.get('force')) === '1';
			const normalizedPercent = percent !== null ? String(percent) : 'none';
			const normalizedRawPercent = effectivePercent || 'none';
			const normalizedEndPercent = effectiveEndPercent || 'none';
			const currentRenderKey = `${effectiveBook}|${normalizedPercent}|${normalizedRawPercent}|${normalizedEndPercent}`;
			if (!forceDownload && stored?.lastRenderedKey && stored.lastRenderedKey === currentRenderKey) {
				console.log('[testscreen.bmp] 503 unchanged', { totalMs: Date.now() - reqStartMs });
				return new Response('Unchanged — skipping e-reader sleep screen download', {
					status: 503,
					headers: { 'Cache-Control': 'no-store' },
				});
			}

			const skipCover = cleanTemplateValue(url.searchParams.get('cover')) === '0';
			const coverResult: CoverFetchResult = skipCover
				? { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: false }
				: await fetchBookCoverDataUri(
						bookTitle,
						bookAuthor,
						stored?.coverBookKey,
						stored?.lastCoverDataUri,
					);

			const bookKey = `${bookTitle.toLowerCase().trim()}|||${(bookAuthor || '').toLowerCase().trim()}`;
			const nextRenderKey = `${effectiveBook}|${normalizedPercent}|${normalizedRawPercent}|${normalizedEndPercent}`;
			const shouldPersistCover =
				Boolean(coverResult.coverDataUri) &&
				!coverResult.fromCache &&
				!coverResult.coverStatus &&
				!coverResult.blackCover &&
				(coverResult.coverDataUri?.length ?? 0) <= MAX_CACHED_COVER_CHARS;

			if (shouldPersistCover || (stored && stored.lastRenderedKey !== nextRenderKey)) {
				const baseState: StoredReaderState = stored ?? {
					book: effectiveBook,
					percent: effectivePercent,
					endPercent: effectiveEndPercent,
					ts: '',
					updatedAt: new Date().toISOString(),
					recentExits: [],
				};
				await saveStoredReaderState(env, {
					...baseState,
					book: baseState.book || effectiveBook,
					percent: baseState.percent || effectivePercent,
					endPercent: baseState.endPercent || effectiveEndPercent,
					updatedAt: new Date().toISOString(),
					coverBookKey: shouldPersistCover ? bookKey : baseState.coverBookKey,
					lastCoverDataUri: shouldPersistCover
						? (coverResult.coverDataUri ?? undefined)
						: baseState.lastCoverDataUri,
					lastRenderedKey: nextRenderKey,
				});
			}

			const svg = buildTestScreenSvg({
				dateStr,
				timeStr,
				bookTitle,
				bookAuthor,
				percent,
				coverDataUri: coverResult.coverDataUri,
				coverStatus: coverResult.coverStatus,
				blackCover: coverResult.blackCover,
			});

			const bmp = await renderBmpFromSvg(svg);
			console.log('[testscreen.bmp] 200 ok', { totalMs: Date.now() - reqStartMs });
			return new Response(bmp, {
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'image/bmp',
				},
			});
		} catch (error) {
			console.error('Test screen generation failed', { totalMs: Date.now() - reqStartMs, error });
			const fallbackSvg = buildTestScreenSvg({
				dateStr,
				timeStr,
				bookTitle: 'No Book Open',
				bookAuthor: '',
				percent: null,
				coverDataUri: null,
				coverStatus: null,
				blackCover: true,
			});
			const bmp = await renderBmpFromSvg(fallbackSvg);
			return new Response(bmp, {
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'image/bmp',
				},
			});
		}
	},
};
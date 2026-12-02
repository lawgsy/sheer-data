import { Resvg, initWasm } from '@resvg/resvg-wasm';
import resvgWasm from '@resvg/resvg-wasm/index_bg.wasm';
import barrioFont from './Barrio-Regular.ttf';
import interFont from './InterVariable.ttf';
import libreFont from './LibreBaskerville-Regular.ttf';
import newsreaderFont from './Newsreader-VariableFont_opsz,wght.ttf';
import playfairFont from './PlayfairDisplay-VariableFont_wght.ttf';
import berfshireFont from './BerkshireSwash-Regular.ttf';

const fonts = [
	{ name: 'Berkshire Swash', data: new Uint8Array(berfshireFont) },
	{ name: 'Newsreader', data: new Uint8Array(newsreaderFont) },
	{ name: 'Barrio', data: new Uint8Array(barrioFont) },
	{ name: 'Inter', data: new Uint8Array(interFont) },
	{ name: 'Libre Baskerville', data: new Uint8Array(libreFont) },
	{ name: 'Playfair Display', data: new Uint8Array(playfairFont) },
];

const normalFont = fonts[1];
const titleFont = fonts[0];
const authorFont = fonts[5];

interface Env {
	READER_STATE?: KVNamespace;
}

interface StoredReaderState {
	book: string;
	percent: string;
	endPercent: string;
	ts: string;
	updatedAt: string;
}

const WIDTH = 480;
const HEIGHT = 800;
const ROW_BYTES = WIDTH / 8;
const STATE_KEY = 'latest_reader_state';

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
	// CrossPoint leaves unrecognized/unexpanded placeholders as literal "{...}"
	if (/^\{[a-zA-Z0-9_.-]+\}$/.test(trimmed)) return '';
	return trimmed;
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

const NOISE_FOLDERS = new Set([
	'books',
	'book',
	'ebooks',
	'ebook',
	'library',
	'calibre',
	'somejunk',
	'blabla',
	'deepdirectory',
]);

function normalizeAuthorName(rawAuthor: string): string {
	const cleaned = rawAuthor.replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
	const commaMatch = /^([^,]+),\s*([^,]+)$/.exec(cleaned);
	if (commaMatch && !/\b(and|et al\.?)\b|&/i.test(cleaned)) {
		return `${commaMatch[2].trim()} ${commaMatch[1].trim()}`;
	}
	return cleaned;
}

function cleanTitleString(rawTitle: string): string {
	return rawTitle
		.replace(/^\s*[\[(]\d{4}[\])]\s*[-–—:]?\s*/g, '')
		.replace(/^\s*\d{4}\s*[-–—]\s*/g, '')
		.replace(/_/g, ' ')
		.replace(/\s+/g, ' ')
		.trim();
}

function looksLikeSeriesFolder(segment: string): boolean {
	const trimmed = segment.trim();
	return /^(\d+\s*[.):-]\s*|(?:book|vol\.?|volume)\s*\d+\b)/i.test(trimmed);
}

type BookFormatRule = (segments: string[], fileStem: string) => { title: string; author: string } | null;

const BOOK_FORMAT_RULES: BookFormatRule[] = [
	(_segments, fileStem) => {
		const dashMatch = /^(.+?)\s+-\s+(.+)$/.exec(fileStem);
		if (!dashMatch) return null;
		const author = normalizeAuthorName(dashMatch[1]);
		const title = cleanTitleString(dashMatch[2]);
		if (!author || !title) return null;
		return { title, author };
	},
	(segments, fileStem) => {
		const dirSegments = segments.slice(0, -1).filter((s) => s.trim().length > 0);
		if (dirSegments.length === 0) return null;

		const title = cleanTitleString(fileStem);
		if (!title) return null;

		for (let i = dirSegments.length - 1; i >= 0; i--) {
			const candidate = dirSegments[i].trim();
			if (NOISE_FOLDERS.has(candidate.toLowerCase())) continue;
			if (looksLikeSeriesFolder(candidate)) continue;
			return {
				title,
				author: normalizeAuthorName(candidate),
			};
		}

		return null;
	},
];

function parseBookPath(rawBook: string): { title: string; author: string } {
	const cleanedBook = cleanTemplateValue(rawBook);
	if (!cleanedBook) {
		return { title: 'No Book Open', author: '' };
	}

	const normalizedPath = cleanedBook.replace(/\\/g, '/').trim();
	const segments = normalizedPath.split('/').filter(Boolean);
	const rawFileName = segments[segments.length - 1] ?? normalizedPath;
	const fileStem = rawFileName.replace(/\.(epub|txt|pdf|mobi|azw3|fb2|cbz|cbr)$/i, '').trim();

	for (const rule of BOOK_FORMAT_RULES) {
		const matched = rule(segments, fileStem);
		if (matched) return matched;
	}

	return {
		title: cleanTitleString(fileStem) || 'Untitled',
		author: 'Unknown Author',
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

async function fetchBookCoverDataUri(title: string, author: string): Promise<string | null> {
	if (!title || title === 'No Book Open') return null;

	const searchUrl = new URL('https://openlibrary.org/search.json');
	searchUrl.searchParams.set('title', title);
	if (author && author !== 'Unknown Author') {
		searchUrl.searchParams.set('author', author);
	}
	searchUrl.searchParams.set('limit', '1');

	const searchRes = await fetch(searchUrl, {
		headers: { Accept: 'application/json' },
	});
	if (!searchRes.ok) return null;

	const searchData = (await searchRes.json()) as {
		docs?: Array<{ cover_i?: number }>;
	};
	const coverId = searchData.docs?.[0]?.cover_i;
	if (!coverId) return null;

	const imgRes = await fetch(`https://covers.openlibrary.org/b/id/${coverId}-L.jpg`);
	if (!imgRes.ok) return null;

	const bytes = new Uint8Array(await imgRes.arrayBuffer());
	let binary = '';
	const chunkSize = 0x8000;
	for (let i = 0; i < bytes.length; i += chunkSize) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
	}
	return `data:image/jpeg;base64,${btoa(binary)}`;
}

interface ScreenPayload {
	dateStr: string;
	timeStr: string;
	bookTitle: string;
	bookAuthor: string;
	percent: number | null;
	coverDataUri: string | null;
}

function buildTestScreenSvg(data: ScreenPayload): string {
	const margin = 32;
	const innerWidth = WIDTH - margin * 2;

	// Fixed vertical anchors near the lower portion of the screen
	const authorY = 650;
	// const authorY = 598;
	const progressLabelY = 700;
	const progressBarY = progressLabelY + 12; // 648
	const progressBarHeight = 12;
	const footerLineY = 738;
	const footerTextY = 766;

	const svgParts: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
		`<defs>`,
		`<linearGradient id="bottomFade" x1="0" y1="0" x2="0" y2="1">`,
		`<stop offset="0%" stop-color="#ffffff" stop-opacity="0"/>`,
		`<stop offset="68%" stop-color="#ffffff" stop-opacity="0"/>`,
		`<stop offset="78%" stop-color="#ffffff" stop-opacity="0.55"/>`,
		`<stop offset="88%" stop-color="#ffffff" stop-opacity="0.92"/>`,
		`<stop offset="96%" stop-color="#ffffff" stop-opacity="1"/>`,
		`</linearGradient>`,
		`</defs>`,
		`<rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>`,
	];

	if (data.coverDataUri) {
		svgParts.push(
			`<image href="${data.coverDataUri}" x="0" y="0" width="${WIDTH}" height="${HEIGHT}" preserveAspectRatio="xMidYMid slice"/>`,
			`<rect x="0" y="0" width="${WIDTH}" height="${HEIGHT}" fill="url(#bottomFade)"/>`,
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
			`<text x="${margin}" y="${lineY}" font-family="${titleFont.name}" font-size="${titleFontSize}" font-weight="400" fill="#000000">${escapeXml(line)}</text>`,
		);
	});

	if (data.bookAuthor) {
		const authorText = wrapText(data.bookAuthor, 38, 1)[0] ?? data.bookAuthor;
		svgParts.push(
			`<text x="${margin}" y="${authorY}" font-family="${authorFont.name}" font-size="20" font-weight="600" fill="#000000">${escapeXml(authorText)}</text>`,
		);
	}

	if (data.percent !== null && Number.isFinite(data.percent)) {
		const clamped = Math.max(0, Math.min(100, data.percent));
		const rounded = Math.round(clamped);
		const caption = getProgressCaption(rounded);
		const fillWidth = Math.round((innerWidth * clamped) / 100);

		svgParts.push(
			`<text x="${margin}" y="${progressLabelY}" font-family="${normalFont}" font-size="15" font-weight="700" fill="#000000">${rounded}%</text>`,
			`<text x="${WIDTH - margin}" y="${progressLabelY}" text-anchor="end" font-family="${normalFont}" font-size="14" font-weight="500" fill="#000000">${escapeXml(caption)}</text>`,
			`<rect x="${margin}" y="${progressBarY}" width="${innerWidth}" height="${progressBarHeight}" fill="#d4d4d4"/>`,
		);
		if (fillWidth > 0) {
			svgParts.push(
				`<rect x="${margin}" y="${progressBarY}" width="${fillWidth}" height="${progressBarHeight}" fill="#000000"/>`,
			);
		}
	}

	svgParts.push(
		`<line x1="${margin}" y1="${footerLineY}" x2="${WIDTH - margin}" y2="${footerLineY}" stroke="#000000" stroke-width="1.5"/>`,
		`<text x="${margin}" y="${footerTextY}" font-family="${normalFont}" font-size="14" font-weight="700" fill="#000000">${escapeXml(data.dateStr)}</text>`,
		`<text x="${WIDTH - margin}" y="${footerTextY}" text-anchor="end" font-family="${normalFont}" font-size="13" font-weight="500" fill="#000000">${escapeXml(data.timeStr)}</text>`,
	);

	svgParts.push(`</svg>`);
	return svgParts.join('');
}

function buildDebugScreenSvg(params: {
	method: string;
	path: string;
	timeStr: string;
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
		`<text x="${margin}" y="${y}" font-family="${titleFont.name}" font-size="18" font-weight="800" fill="#000000">SLEEP DEBUG (${escapeXml(params.method)} ${escapeXml(params.path)})</text>`,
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
			`<text x="${margin}" y="${y}" font-family="${titleFont.name}" font-size="12" font-weight="800" fill="#000000" letter-spacing="0.8">${escapeXml(title)}</text>`,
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

	const bodyRows =
		params.bodyEntries.length > 0
			? params.bodyEntries.map(([k, v]) => `${k}: ${v}`)
			: params.rawBody.trim()
				? [`raw: ${params.rawBody.trim()}`]
				: [];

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

	view.setUint8(0, 0x42); // 'B'
	view.setUint8(1, 0x4d); // 'M'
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

	const lumBuffer = new Float32Array(width * height);
	for (let i = 0; i < width * height; i++) {
		const p = i * 4;
		const alpha = pixels[p + 3] / 255;
		const red = pixels[p] * alpha + 255 * (1 - alpha);
		const green = pixels[p + 1] * alpha + 255 * (1 - alpha);
		const blue = pixels[p + 2] * alpha + 255 * (1 - alpha);
		lumBuffer[i] = 0.299 * red + 0.587 * green + 0.114 * blue;
	}

	for (let y = 0; y < height; y++) {
		const outputRow = (height - 1 - y) * ROW_BYTES;
		for (let x = 0; x < width; x++) {
			const idx = y * width + x;
			const oldVal = lumBuffer[idx];
			const newVal = oldVal < 128 ? 0 : 255;
			const err = oldVal - newVal;

			if (newVal === 0) {
				output[outputRow + (x >> 3)] &= ~(0x80 >> (x & 7));
			}

			if (x + 1 < width) lumBuffer[idx + 1] += err * (7 / 16);
			if (y + 1 < height) {
				if (x > 0) lumBuffer[idx + width - 1] += err * (3 / 16);
				lumBuffer[idx + width] += err * (5 / 16);
				if (x + 1 < width) lumBuffer[idx + width + 1] += err * (1 / 16);
			}
		}
	}

	return buffer;
}


async function renderBmpFromSvg(svg: string): Promise<ArrayBuffer> {
	await initializeWasm();
	const renderer = new Resvg(svg, {
		background: '#ffffff',
		fitTo: { mode: 'original' },
		font: {
			defaultFontFamily: 'Inter',
			// fontBuffers: [new Uint8Array(interFont), new Uint8Array(barrioFont)],
			fontBuffers: [new Uint8Array(authorFont.data), new Uint8Array(titleFont.data), new Uint8Array(normalFont.data)],
			loadSystemFonts: false,
			sansSerifFamily: 'Inter',
		},
	});
	const image = renderer.render();
	try {
		return createBmp(image.pixels, image.width, image.height);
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
				return JSON.parse(raw) as StoredReaderState;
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
		const url = new URL(request.url);

		const queryEntries = Array.from(url.searchParams.entries());
		const bodyEntries: Array<[string, string]> = [];
		const bodyMap: Record<string, string> = {};
		let rawBody = '';

		if (request.method !== 'GET' && request.method !== 'HEAD') {
			rawBody = await request.text();
		}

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
				bodyEntries.push(['raw', rawBody.trim()]);
			}
		}

		const headerEntries = Array.from(request.headers.entries());
		const cfTimezone = (request.cf as { timezone?: string } | undefined)?.timezone;
		const tz = cleanTemplateValue(url.searchParams.get('tz')) || cfTimezone || 'UTC';
		const { dateStr, timeStr } = formatPrettyDateTime(new Date(), tz);

		// POST /state: stores the latest reading state (e.g. from reader.exit)
		if (url.pathname === '/state') {
			if (request.method !== 'POST') {
				return new Response('Method not allowed', { status: 405, headers: { 'Cache-Control': 'no-store' } });
			}
			const existing = await loadStoredReaderState(env);
			const incomingBook = cleanTemplateValue(
				bodyMap.book ?? bodyMap.path ?? bodyMap.file ?? bodyMap.epub ?? bodyMap.current_book ?? url.searchParams.get('book'),
			);
			const incomingPercent = cleanTemplateValue(
				bodyMap.percent ?? bodyMap.pct ?? bodyMap.progress ?? url.searchParams.get('percent'),
			);
			const incomingEndPercent = cleanTemplateValue(
				bodyMap.end_percent ?? url.searchParams.get('end_percent'),
			);
			const incomingTs = cleanTemplateValue(bodyMap.ts ?? bodyMap.timestamp ?? url.searchParams.get('ts'));

			const merged: StoredReaderState = {
				book: incomingBook || existing?.book || '',
				percent: incomingPercent || existing?.percent || '',
				endPercent: incomingEndPercent || existing?.endPercent || '',
				ts: incomingTs || existing?.ts || '',
				updatedAt: new Date().toISOString(),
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
				const svg = buildDebugScreenSvg({
					method: request.method,
					path: url.pathname,
					timeStr,
					queryEntries,
					bodyEntries,
					rawBody,
					headerEntries,
				});
				const bmp = await renderBmpFromSvg(svg);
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
			const effectivePercent = directPercent || stored?.percent || '';
			const parsedPercent = effectivePercent !== '' ? Number(effectivePercent) : Number.NaN;
			const percent = Number.isFinite(parsedPercent) ? parsedPercent : null;

			const skipCover = cleanTemplateValue(url.searchParams.get('cover')) === '0';
			const coverDataUri = skipCover ? null : await fetchBookCoverDataUri(bookTitle, bookAuthor);

			const svg = buildTestScreenSvg({
				dateStr,
				timeStr,
				bookTitle,
				bookAuthor,
				percent,
				coverDataUri,
			});

			const bmp = await renderBmpFromSvg(svg);
			return new Response(bmp, {
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'image/bmp',
				},
			});
		} catch (error) {
			console.error('Test screen generation failed', error);
			return new Response('Test screen generation failed', {
				status: 502,
				headers: { 'Cache-Control': 'no-store' },
			});
		}
	},
};
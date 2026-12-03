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

type PanelId = 'reader' | 'horoscope';
type BayerPreset = '2x2' | '4x4' | '8x8';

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

interface HoroscopeCache {
	cacheKey: string;
	readingDate: string;
	sign: string;
	horoscope: string;
	fetchedAt: string;
}

interface GlobalSettings {
	timezone: string;
	bayerMatrix: BayerPreset;
}

interface ReaderSettings {
	showCover: boolean;
}

interface HoroscopeSettings {
	birthDate: string;
	personalHeader: string;
	showSignDates: boolean;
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
	activePanel?: PanelId;
	global?: Partial<GlobalSettings>;
	reader?: Partial<ReaderSettings>;
	horoscope?: Partial<HoroscopeSettings>;
	horoscopeCache?: HoroscopeCache;
}

interface ResolvedPanelConfig {
	activePanel: PanelId;
	global: GlobalSettings;
	reader: ReaderSettings;
	horoscope: HoroscopeSettings;
}

const WIDTH = 480;
const HEIGHT = 800;
const ROW_BYTES = WIDTH / 8;
const STATE_KEY = 'latest_reader_state';
const MAX_RECENT_EXITS = 5;
const COVER_TIMEOUT_MS1 = 5000;
const COVER_TIMEOUT_MS2 = 10000;
const HOROSCOPE_TIMEOUT_MS = 6000;
const MAX_CACHED_COVER_CHARS = 1_500_000;

const DEFAULT_PANEL_CONFIG: ResolvedPanelConfig = {
	activePanel: 'reader',
	global: {
		timezone: 'UTC',
		bayerMatrix: '4x4',
	},
	reader: {
		showCover: true,
	},
	horoscope: {
		birthDate: '',
		personalHeader: 'Personal Horoscope',
		showSignDates: true,
	},
};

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

function getBayerConfig(preset: BayerPreset | undefined): { matrix: number[][]; mask: number; key: BayerPreset } {
	if (preset === '2x2') return { matrix: BAYER_2X2, mask: 1, key: '2x2' };
	if (preset === '8x8') return { matrix: BAYER_8X8, mask: 7, key: '8x8' };
	return { matrix: BAYER_4X4, mask: 3, key: '4x4' };
}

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

function formatPrettyDateTime(date: Date, timeZone: string): { dateStr: string; timeStr: string; localIsoDate: string } {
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

	const ymdParts = new Intl.DateTimeFormat('en-CA', {
		timeZone: tz,
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
	}).formatToParts(date);
	const y = ymdParts.find((p) => p.type === 'year')?.value ?? '1970';
	const m = ymdParts.find((p) => p.type === 'month')?.value ?? '01';
	const d = ymdParts.find((p) => p.type === 'day')?.value ?? '01';

	return {
		dateStr: `${weekday}, ${month} ${dayNum}${getOrdinalSuffix(dayNum)}, ${year}`,
		timeStr: `Updated ${timeStr}`,
		localIsoDate: `${y}-${m}-${d}`,
	};
}

function resolvePanelConfig(stored: StoredReaderState | null, cfTimezone?: string): ResolvedPanelConfig {
	const activePanel: PanelId =
		stored?.activePanel === 'horoscope' || stored?.activePanel === 'reader'
			? stored.activePanel
			: DEFAULT_PANEL_CONFIG.activePanel;

	const rawMatrix = stored?.global?.bayerMatrix;
	const bayerMatrix: BayerPreset =
		rawMatrix === '2x2' || rawMatrix === '4x4' || rawMatrix === '8x8'
			? rawMatrix
			: DEFAULT_PANEL_CONFIG.global.bayerMatrix;

	const timezone =
		cleanTemplateValue(stored?.global?.timezone) || cfTimezone || DEFAULT_PANEL_CONFIG.global.timezone;

	return {
		activePanel,
		global: {
			timezone,
			bayerMatrix,
		},
		reader: {
			showCover:
				typeof stored?.reader?.showCover === 'boolean'
					? stored.reader.showCover
					: DEFAULT_PANEL_CONFIG.reader.showCover,
		},
		horoscope: {
			birthDate: cleanTemplateValue(stored?.horoscope?.birthDate) || DEFAULT_PANEL_CONFIG.horoscope.birthDate,
			personalHeader:
				cleanTemplateValue(stored?.horoscope?.personalHeader) || DEFAULT_PANEL_CONFIG.horoscope.personalHeader,
			showSignDates:
				typeof stored?.horoscope?.showSignDates === 'boolean'
					? stored.horoscope.showSignDates
					: DEFAULT_PANEL_CONFIG.horoscope.showSignDates,
		},
	};
}

function getZodiacFromBirthDate(birthDateStr: string): {
	sign: string;
	dates: string;
	element: string;
	valid: boolean;
} {
	const match = birthDateStr.trim().match(/^(?:\d{4}-)?(\d{1,2})-(\d{1,2})$/);
	if (!match) {
		return { sign: 'Aries', dates: 'Mar 21 - Apr 19', element: 'Fire', valid: false };
	}
	const month = Number(match[1]);
	const day = Number(match[2]);
	if (month < 1 || month > 12 || day < 1 || day > 31) {
		return { sign: 'Aries', dates: 'Mar 21 - Apr 19', element: 'Fire', valid: false };
	}
	const mmdd = month * 100 + day;

	if (mmdd >= 321 && mmdd <= 419) return { sign: 'Aries', dates: 'Mar 21 - Apr 19', element: 'Fire', valid: true };
	if (mmdd >= 420 && mmdd <= 520) return { sign: 'Taurus', dates: 'Apr 20 - May 20', element: 'Earth', valid: true };
	if (mmdd >= 521 && mmdd <= 620) return { sign: 'Gemini', dates: 'May 21 - Jun 20', element: 'Air', valid: true };
	if (mmdd >= 621 && mmdd <= 722) return { sign: 'Cancer', dates: 'Jun 21 - Jul 22', element: 'Water', valid: true };
	if (mmdd >= 723 && mmdd <= 822) return { sign: 'Leo', dates: 'Jul 23 - Aug 22', element: 'Fire', valid: true };
	if (mmdd >= 823 && mmdd <= 922) return { sign: 'Virgo', dates: 'Aug 23 - Sep 22', element: 'Earth', valid: true };
	if (mmdd >= 923 && mmdd <= 1022) return { sign: 'Libra', dates: 'Sep 23 - Oct 22', element: 'Air', valid: true };
	if (mmdd >= 1023 && mmdd <= 1121) return { sign: 'Scorpio', dates: 'Oct 23 - Nov 21', element: 'Water', valid: true };
	if (mmdd >= 1122 && mmdd <= 1221)
		return { sign: 'Sagittarius', dates: 'Nov 22 - Dec 21', element: 'Fire', valid: true };
	if (mmdd >= 1222 || mmdd <= 119)
		return { sign: 'Capricorn', dates: 'Dec 22 - Jan 19', element: 'Earth', valid: true };
	if (mmdd >= 120 && mmdd <= 218)
		return { sign: 'Aquarius', dates: 'Jan 20 - Feb 18', element: 'Air', valid: true };
	return { sign: 'Pisces', dates: 'Feb 19 - Mar 20', element: 'Water', valid: true };
}

function getZodiacIconSvg(sign: string, x: number, y: number, size: number, strokeColor: string): string {
	const glyphs: Record<string, string> = {
		Aries: `<path d="M12 7.5a4.5 4.5 0 1 1 5 4.5"/><path d="M7 12a4.5 4.5 0 1 1 5-4.5V21"/>`,
		Taurus: `<circle cx="12" cy="15" r="6"/><path d="M18 3A6 6 0 0 1 6 3"/>`,
		Gemini: `<path d="M6 4h12"/><path d="M6 20h12"/><path d="M9 4v16"/><path d="M15 4v16"/>`,
		Cancer: `<circle cx="7" cy="9" r="3"/><circle cx="17" cy="15" r="3"/><path d="M10 7h7a4 4 0 0 1 4 4"/><path d="M14 17H7a4 4 0 0 1-4-4"/>`,
		Leo: `<circle cx="7" cy="16" r="3"/><path d="M10 16c0-5 2-11 7-11a4 4 0 0 1 0 8c-2 0-3 2-3 5a3 3 0 0 0 6 0"/>`,
		Virgo: `<path d="M5 5v12"/><path d="M5 9a4 4 0 0 1 7 2v6"/><path d="M12 11a4 4 0 0 1 7 2v6c0 2-2 3-4 2"/>`,
		Libra: `<path d="M4 17h16"/><path d="M6 13h12a6 6 0 1 0-12 0Z"/>`,
		Scorpio: `<path d="M4 5v12"/><path d="M4 9a4 4 0 0 1 7 2v6"/><path d="M11 11a4 4 0 0 1 7 2v6l3-3"/><path d="M18 19l-3 3"/>`,
		Sagittarius: `<path d="M5 19 19 5"/><path d="M12 5h7v7"/>`,
		Capricorn: `<path d="M4 6l5 11 4-8v9a3 3 0 0 0 6 0v-3a3 3 0 1 0-3 3"/>`,
		Aquarius: `<path d="M3 9l4-3 4 3 4-3 4 3 2-2"/><path d="M3 16l4-3 4 3 4-3 4 3 2-2"/>`,
		Pisces: `<path d="M6 4a16 16 0 0 0 0 16"/><path d="M18 4a16 16 0 0 1 0 16"/><path d="M4 12h16"/>`,
	};
	const inner = glyphs[sign] ?? glyphs.Aries;
	return `<g transform="translate(${x}, ${y}) scale(${size / 24})" fill="none" stroke="${strokeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${inner}</g>`;
}

async function fetchDailyHoroscope(
	sign: string,
	localIsoDate: string,
	cached: HoroscopeCache | undefined,
	forceRefresh: boolean,
): Promise<{ readingDate: string; horoscope: string; fromCache: boolean }> {
	const cacheKey = `${sign.toLowerCase()}|||${localIsoDate}`;
	if (!forceRefresh && cached && cached.cacheKey === cacheKey && cached.horoscope) {
		console.log('[horoscope] cache hit', { cacheKey });
		return { readingDate: cached.readingDate || localIsoDate, horoscope: cached.horoscope, fromCache: true };
	}

	const startMs = Date.now();
	try {
		const apiUrl = new URL('https://freehoroscopeapi.com/api/v1/get-horoscope/daily');
		apiUrl.searchParams.set('sign', sign.toLowerCase());
		console.log('[horoscope] fetch start', { sign, localIsoDate });

		const res = await fetchWithTimeout(
			apiUrl,
			{ headers: { Accept: 'application/json' } },
			HOROSCOPE_TIMEOUT_MS,
		);
		const elapsedMs = Date.now() - startMs;
		if (!res.ok) {
			console.warn('[horoscope] api non-ok', { sign, status: res.status, elapsedMs });
			return {
				readingDate: localIsoDate,
				horoscope:
					'Steady rhythms serve you well today. Give your attention to one clear priority at a time, and save unhurried quiet for the evening.',
				fromCache: false,
			};
		}

		const payload = (await res.json()) as {
			data?: { date?: string; horoscope?: string };
		};
		const text = payload.data?.horoscope?.trim();
		console.log('[horoscope] fetch done', { sign, elapsedMs, hasText: Boolean(text) });
		return {
			readingDate: payload.data?.date || localIsoDate,
			horoscope:
				text ||
				'Steady rhythms serve you well today. Give your attention to one clear priority at a time, and save unhurried quiet for the evening.',
			fromCache: false,
		};
	} catch (error) {
		console.warn('[horoscope] fetch threw error', {
			sign,
			elapsedMs: Date.now() - startMs,
			error: error instanceof Error ? error.message : String(error),
		});
		return {
			readingDate: localIsoDate,
			horoscope:
				'A calm pace helps today unfold smoothly. Keep commitments light, notice small details around you, and rest early when the day winds down.',
			fromCache: false,
		};
	}
}

function buildHoroscopeScreenSvg(params: {
	dateStr: string;
	timeStr: string;
	personalHeader: string;
	birthDate: string;
	sign: string;
	zodiacDates: string;
	element: string;
	showSignDates: boolean;
	readingDate: string;
	horoscopeText: string;
}): string {
	const margin = 32;
	const footerLineY = 738;
	const footerTextY = 766;

	const headerLabel = params.personalHeader.trim() || 'Personal Horoscope';
	const subtitleText = params.showSignDates
		? `${params.element} · ${params.zodiacDates}`
		: `${params.element} Sign`;

	const normalizedText = params.horoscopeText.replace(/\s+/g, ' ').trim();
	const sentences = normalizedText.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? [normalizedText];
	const midIdx = sentences.length > 2 ? Math.ceil(sentences.length / 2) : sentences.length;
	const paragraph1 = sentences.slice(0, midIdx).join(' ').trim();
	const paragraph2 = sentences.slice(midIdx).join(' ').trim();

	const p1Lines = wrapText(paragraph1, 42, 7);
	const p2Lines = paragraph2 ? wrapText(paragraph2, 42, 7) : [];

	const parts: string[] = [
		`<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
		`<rect width="${WIDTH}" height="${HEIGHT}" fill="#ffffff"/>`,
		`<text x="${margin}" y="42" font-family="${normalFont}" font-size="13" font-weight="700" letter-spacing="1.1" fill="#000000">${escapeXml(headerLabel.toUpperCase())}</text>`,
		`<text x="${WIDTH - margin}" y="42" text-anchor="end" font-family="${normalFont}" font-size="13" font-weight="500" fill="#000000">${escapeXml(params.readingDate)}</text>`,
		getZodiacIconSvg(params.sign, margin, 68, 68, '#000000'),
		`<text x="${margin + 86}" y="108" font-family="${titleFont}" font-size="44" font-weight="400" fill="#000000">${escapeXml(params.sign)}</text>`,
		`<text x="${margin + 86}" y="136" font-family="${authorFont}" font-size="18" font-weight="600" fill="#000000">${escapeXml(subtitleText)}</text>`,
		`<line x1="${margin}" y1="162" x2="${WIDTH - margin}" y2="162" stroke="#000000" stroke-width="1.5"/>`,
		`<text x="${margin}" y="194" font-family="${normalFont}" font-size="12" font-weight="700" letter-spacing="1.0" fill="#000000">DAILY READING</text>`,
	];

	let y = 228;
	const lineHeight = 30;
	for (const line of p1Lines) {
		if (y > footerLineY - 36) break;
		parts.push(
			`<text x="${margin}" y="${y}" font-family="${normalFont}" font-size="20" font-weight="400" fill="#000000">${escapeXml(line)}</text>`,
		);
		y += lineHeight;
	}

	if (p2Lines.length > 0 && y + 20 < footerLineY - 24) {
		y += 14;
		for (const line of p2Lines) {
			if (y > footerLineY - 28) break;
			parts.push(
				`<text x="${margin}" y="${y}" font-family="${normalFont}" font-size="20" font-weight="400" fill="#000000">${escapeXml(line)}</text>`,
			);
			y += lineHeight;
		}
	}

	const noteText = params.birthDate ? `Born ${params.birthDate}` : 'Set birth date in WebUI';
	parts.push(
		`<text x="${margin}" y="${footerLineY - 14}" font-family="${normalFont}" font-size="12" font-weight="500" fill="#000000">${escapeXml(noteText)}</text>`,
		`<rect x="${WIDTH - margin - 64}" y="${footerLineY - 28}" width="64" height="20" fill="#000000"/>`,
		`<text x="${WIDTH - margin - 32}" y="${footerLineY - 14}" text-anchor="middle" font-family="${normalFont}" font-size="11" font-weight="700" fill="#ffffff">${escapeXml(params.sign.toUpperCase())}</text>`,
		`<line x1="${margin}" y1="${footerLineY}" x2="${WIDTH - margin}" y2="${footerLineY}" stroke="#000000" stroke-width="1.5"/>`,
		`<text x="${margin}" y="${footerTextY}" font-family="${normalFont}" font-size="14" font-weight="700" fill="#000000">${escapeXml(params.dateStr)}</text>`,
		`<text x="${WIDTH - margin}" y="${footerTextY}" text-anchor="end" font-family="${normalFont}" font-size="13" font-weight="500" fill="#000000">${escapeXml(params.timeStr)}</text>`,
		`</svg>`,
	);

	return parts.join('');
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
				`activePanel: ${params.storedState.activePanel || 'reader'}`,
				`book: ${params.storedState.book || '(none)'}`,
				`percent: ${params.storedState.percent || '(none)'}`,
				`birthDate: ${params.storedState.horoscope?.birthDate || '(none)'}`,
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

function createBmp(
	pixels: Uint8Array,
	width: number,
	height: number,
	bayerPreset?: BayerPreset,
): ArrayBuffer {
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

	const { matrix, mask } = getBayerConfig(bayerPreset);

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

	return buffer;
}

async function renderBmpFromSvg(svg: string, bayerPreset?: BayerPreset): Promise<ArrayBuffer> {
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
		const bmp = createBmp(image.pixels, image.width, image.height, bayerPreset);
		const bmpMs = Date.now() - bmpStartMs;
		console.log('[render] timing', {
			wasmMs,
			svgRenderMs,
			bmpMs,
			bayerPreset: bayerPreset ?? '4x4',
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
		'Not found. Try /testscreen.bmp, /horoscope.bmp, /sleep.bmp, /panels.json, /select-panel, /panel, or /debug.bmp',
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
					activePanel: parsed.activePanel,
					global: parsed.global,
					reader: parsed.reader,
					horoscope: parsed.horoscope,
					horoscopeCache: parsed.horoscopeCache,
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

function corsHeaders(): Record<string, string> {
	return {
		'Access-Control-Allow-Origin': '*',
		'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
		'Access-Control-Allow-Headers': 'Content-Type',
	};
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		if (request.method === 'OPTIONS') {
			return new Response(null, { status: 204, headers: corsHeaders() });
		}

		const reqStartMs = Date.now();
		const url = new URL(request.url);

		const queryEntries = Array.from(url.searchParams.entries());
		const bodyEntries: Array<[string, string]> = [];
		const bodyMap: Record<string, string> = {};
		let parsedJsonObj: Record<string, unknown> | null = null;
		let rawBody = '';
		let jsonParseFailed = false;

		if (request.method !== 'GET' && request.method !== 'HEAD') {
			rawBody = await request.text();
		}
		console.log(
			'[payload]`',
			JSON.stringify({
				method: request.method,
				path: url.pathname,
				query: Object.fromEntries(url.searchParams.entries()),
				rawBody,
				randomId: Math.random().toString(36).slice(2, 8),
			}),
		);
		if (rawBody.trim()) {
			try {
				const parsed = JSON.parse(rawBody);
				if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
					parsedJsonObj = parsed as Record<string, unknown>;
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
		const storedForConfig = await loadStoredReaderState(env);
		const panelConfig = resolvePanelConfig(storedForConfig, cfTimezone);
		const tz = cleanTemplateValue(url.searchParams.get('tz')) || panelConfig.global.timezone || 'UTC';
		const { dateStr, timeStr, localIsoDate } = formatPrettyDateTime(new Date(), tz);
		const bayerPreset = panelConfig.global.bayerMatrix;

		if (url.pathname === '/panels.json') {
			const currentActive = panelConfig.activePanel;
			const items = [
				{
					id: 'reader',
					title: currentActive === 'reader' ? '[Active] Reading Progress' : 'Reading Progress',
					subtitle: 'Switches active panel to testscreen.bmp',
					url: `${url.origin}/select-panel?panel=reader`,
				},
				{
					id: 'horoscope',
					title: currentActive === 'horoscope' ? '[Active] Daily Horoscope' : 'Daily Horoscope',
					subtitle: 'Switches active panel to horoscope.bmp',
					url: `${url.origin}/select-panel?panel=horoscope`,
				},
			];

			return new Response(JSON.stringify({ items }), {
				status: 200,
				headers: {
					...corsHeaders(),
					'Cache-Control': 'no-store',
					'Content-Type': 'application/json',
				},
			});
		}

		if (url.pathname === '/select-panel') {
			const chosen: PanelId = url.searchParams.get('panel') === 'horoscope' ? 'horoscope' : 'reader';
			const existing: StoredReaderState = storedForConfig ?? {
				book: '',
				percent: '',
				endPercent: '',
				ts: '',
				updatedAt: new Date().toISOString(),
				recentExits: [],
			};

			const updatedState: StoredReaderState = {
				...existing,
				updatedAt: new Date().toISOString(),
				activePanel: chosen,
				global: {
					timezone: panelConfig.global.timezone,
					bayerMatrix: panelConfig.global.bayerMatrix,
				},
				reader: {
					showCover: panelConfig.reader.showCover,
				},
				horoscope: {
					birthDate: panelConfig.horoscope.birthDate,
					personalHeader: panelConfig.horoscope.personalHeader,
					showSignDates: panelConfig.horoscope.showSignDates,
				},
			};
			await saveStoredReaderState(env, updatedState);

			const forwardUrl = new URL(request.url);
			forwardUrl.pathname = chosen === 'horoscope' ? '/horoscope.bmp' : '/testscreen.bmp';
			forwardUrl.searchParams.set('force', '1');
			return await this.fetch(new Request(forwardUrl.toString(), request), env, ctx);
		}

		if (url.pathname === '/panel') {
			if (request.method === 'GET') {
				return new Response(
					JSON.stringify({
						ok: true,
						config: panelConfig,
						readerState: storedForConfig,
					}),
					{
						status: 200,
						headers: {
							...corsHeaders(),
							'Cache-Control': 'no-store',
							'Content-Type': 'application/json',
						},
					},
				);
			}

			if (request.method !== 'POST') {
				return new Response('Method not allowed', {
					status: 405,
					headers: { ...corsHeaders(), 'Cache-Control': 'no-store' },
				});
			}

			if (jsonParseFailed) {
				return new Response(JSON.stringify({ ok: false, error: 'Invalid JSON body' }), {
					status: 400,
					headers: {
						...corsHeaders(),
						'Cache-Control': 'no-store',
						'Content-Type': 'application/json',
					},
				});
			}

			const existing: StoredReaderState = storedForConfig ?? {
				book: '',
				percent: '',
				endPercent: '',
				ts: '',
				updatedAt: new Date().toISOString(),
				recentExits: [],
			};

			const requestedPanel =
				(typeof parsedJsonObj?.activePanel === 'string' ? parsedJsonObj.activePanel : bodyMap.activePanel) ||
				url.searchParams.get('activePanel') ||
				existing.activePanel ||
				'reader';
			const nextActivePanel: PanelId = requestedPanel === 'horoscope' ? 'horoscope' : 'reader';

			const gObj =
				parsedJsonObj?.global && typeof parsedJsonObj.global === 'object'
					? (parsedJsonObj.global as Record<string, unknown>)
					: {};
			const rObj =
				parsedJsonObj?.reader && typeof parsedJsonObj.reader === 'object'
					? (parsedJsonObj.reader as Record<string, unknown>)
					: {};
			const hObj =
				parsedJsonObj?.horoscope && typeof parsedJsonObj.horoscope === 'object'
					? (parsedJsonObj.horoscope as Record<string, unknown>)
					: {};

			const nextTimezone =
				cleanTemplateValue(typeof gObj.timezone === 'string' ? gObj.timezone : bodyMap.timezone) ||
				existing.global?.timezone ||
				panelConfig.global.timezone;

			const rawMatrixCandidate =
				(typeof gObj.bayerMatrix === 'string' ? gObj.bayerMatrix : bodyMap.bayerMatrix) ||
				existing.global?.bayerMatrix ||
				'4x4';
			const nextMatrix: BayerPreset =
				rawMatrixCandidate === '2x2' || rawMatrixCandidate === '4x4' || rawMatrixCandidate === '8x8'
					? rawMatrixCandidate
					: '4x4';

			const nextShowCover =
				typeof rObj.showCover === 'boolean'
					? rObj.showCover
					: bodyMap.showCover !== undefined
						? bodyMap.showCover === 'true' || bodyMap.showCover === '1'
						: panelConfig.reader.showCover;

			const nextBirthDate =
				typeof hObj.birthDate === 'string'
					? cleanTemplateValue(hObj.birthDate)
					: bodyMap.birthDate !== undefined
						? cleanTemplateValue(bodyMap.birthDate)
						: panelConfig.horoscope.birthDate;

			const nextPersonalHeader =
				typeof hObj.personalHeader === 'string'
					? cleanTemplateValue(hObj.personalHeader)
					: bodyMap.personalHeader !== undefined
						? cleanTemplateValue(bodyMap.personalHeader)
						: panelConfig.horoscope.personalHeader;

			const nextShowSignDates =
				typeof hObj.showSignDates === 'boolean'
					? hObj.showSignDates
					: bodyMap.showSignDates !== undefined
						? bodyMap.showSignDates === 'true' || bodyMap.showSignDates === '1'
						: panelConfig.horoscope.showSignDates;

			const merged: StoredReaderState = {
				...existing,
				updatedAt: new Date().toISOString(),
				activePanel: nextActivePanel,
				global: {
					timezone: nextTimezone,
					bayerMatrix: nextMatrix,
				},
				reader: {
					showCover: nextShowCover,
				},
				horoscope: {
					birthDate: nextBirthDate,
					personalHeader: nextPersonalHeader || 'Personal Horoscope',
					showSignDates: nextShowSignDates,
				},
			};

			await saveStoredReaderState(env, merged);
			const resolvedAfter = resolvePanelConfig(merged, cfTimezone);
			return new Response(JSON.stringify({ ok: true, config: resolvedAfter }), {
				status: 200,
				headers: {
					...corsHeaders(),
					'Cache-Control': 'no-store',
					'Content-Type': 'application/json',
				},
			});
		}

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
				activePanel: existing?.activePanel,
				global: existing?.global,
				reader: existing?.reader,
				horoscope: existing?.horoscope,
				horoscopeCache: existing?.horoscopeCache,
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
				const bmp = await renderBmpFromSvg(svg, bayerPreset);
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

		const targetEndpoint =
			url.pathname === '/sleep.bmp'
				? panelConfig.activePanel === 'horoscope'
					? '/horoscope.bmp'
					: '/testscreen.bmp'
				: url.pathname;

		if (targetEndpoint === '/horoscope.bmp') {
			try {
				const birthDate =
					cleanTemplateValue(url.searchParams.get('birthDate')) ||
					cleanTemplateValue(bodyMap.birthDate) ||
					panelConfig.horoscope.birthDate;
				const personalHeader =
					cleanTemplateValue(url.searchParams.get('header')) ||
					cleanTemplateValue(bodyMap.personalHeader) ||
					panelConfig.horoscope.personalHeader;
				const showSignDatesParam = url.searchParams.get('showSignDates');
				const showSignDates =
					showSignDatesParam !== null
						? showSignDatesParam !== '0' && showSignDatesParam !== 'false'
						: panelConfig.horoscope.showSignDates;

				const zodiac = getZodiacFromBirthDate(birthDate);
				const forceRefresh = cleanTemplateValue(url.searchParams.get('force')) === '1';

				const fetched = await fetchDailyHoroscope(
					zodiac.sign,
					localIsoDate,
					storedForConfig?.horoscopeCache,
					forceRefresh,
				);

				if (!fetched.fromCache && storedForConfig) {
					await saveStoredReaderState(env, {
						...storedForConfig,
						updatedAt: new Date().toISOString(),
						horoscopeCache: {
							cacheKey: `${zodiac.sign.toLowerCase()}|||${localIsoDate}`,
							readingDate: fetched.readingDate,
							sign: zodiac.sign,
							horoscope: fetched.horoscope,
							fetchedAt: new Date().toISOString(),
						},
					});
				}

				const svg = buildHoroscopeScreenSvg({
					dateStr,
					timeStr,
					personalHeader,
					birthDate,
					sign: zodiac.sign,
					zodiacDates: zodiac.dates,
					element: zodiac.element,
					showSignDates,
					readingDate: fetched.readingDate,
					horoscopeText: fetched.horoscope,
				});

				const bmp = await renderBmpFromSvg(svg, bayerPreset);
				console.log('[horoscope.bmp] 200 ok', { sign: zodiac.sign, totalMs: Date.now() - reqStartMs });
				return new Response(bmp, {
					headers: {
						'Cache-Control': 'no-store',
						'Content-Type': 'image/bmp',
					},
				});
			} catch (error) {
				console.error('Horoscope screen generation failed', { totalMs: Date.now() - reqStartMs, error });
				return new Response('Horoscope screen generation failed', {
					status: 502,
					headers: { 'Cache-Control': 'no-store' },
				});
			}
		}

		if (targetEndpoint !== '/testscreen.bmp') {
			return new Response(formatNotFoundText(queryEntries, bodyEntries, headerEntries), {
				status: 404,
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'text/plain; charset=utf-8',
				},
			});
		}

		try {
			const stored = storedForConfig;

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

			const forceDownload = cleanTemplateValue(url.searchParams.get('force')) === '1';
			const normalizedPercent = percent !== null ? String(percent) : 'none';
			const normalizedRawPercent = effectivePercent || 'none';
			const normalizedEndPercent = effectiveEndPercent || 'none';
			const currentRenderKey = `${effectiveBook}|${normalizedPercent}|${normalizedRawPercent}|${normalizedEndPercent}|${bayerPreset}|${panelConfig.reader.showCover}`;
			if (!forceDownload && stored?.lastRenderedKey && stored.lastRenderedKey === currentRenderKey) {
				console.log('[testscreen.bmp] 503 unchanged', { totalMs: Date.now() - reqStartMs });
				return new Response('Unchanged — skipping e-reader sleep screen download', {
					status: 503,
					headers: { 'Cache-Control': 'no-store' },
				});
			}

			const skipCoverParam = cleanTemplateValue(url.searchParams.get('cover'));
			const skipCover =
				skipCoverParam === '0' || (skipCoverParam === '' && !panelConfig.reader.showCover);
			const coverResult: CoverFetchResult = skipCover
				? { coverDataUri: null, coverStatus: null, fromCache: false, blackCover: false }
				: await fetchBookCoverDataUri(
						bookTitle,
						bookAuthor,
						stored?.coverBookKey,
						stored?.lastCoverDataUri,
					);

			const bookKey = `${bookTitle.toLowerCase().trim()}|||${(bookAuthor || '').toLowerCase().trim()}`;
			const shouldPersistCover =
				Boolean(coverResult.coverDataUri) &&
				!coverResult.fromCache &&
				!coverResult.coverStatus &&
				!coverResult.blackCover &&
				(coverResult.coverDataUri?.length ?? 0) <= MAX_CACHED_COVER_CHARS;

			if (shouldPersistCover || (stored && stored.lastRenderedKey !== currentRenderKey)) {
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
					lastRenderedKey: currentRenderKey,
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

			const bmp = await renderBmpFromSvg(svg, bayerPreset);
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
			const bmp = await renderBmpFromSvg(fallbackSvg, bayerPreset);
			return new Response(bmp, {
				headers: {
					'Cache-Control': 'no-store',
					'Content-Type': 'image/bmp',
				},
			});
		}
	},
};
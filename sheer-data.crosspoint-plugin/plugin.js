CrossPoint.registerPlugin(async (container, api) => {
	// const configPath = `${api.dir}/config.json`;
	const configPath = "/plugins/sheer-data/config.json";
	const defaultWorkerUrl = 'https://sheer-data.lawgsy.workers.dev/';

	function escapeHtml(value) {
		return String(value).replace(/[&<>"']/g, (ch) => ({
			'&': '&amp;',
			'<': '&lt;',
			'>': '&gt;',
			'"': '&quot;',
			"'": '&#39;',
		}[ch]));
	}

	function b64(text) {
		const bytes = new TextEncoder().encode(String(text));
		let binary = '';
		const chunkSize = 0x8000;
		for (let i = 0; i < bytes.length; i += chunkSize) {
			binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
		}
		return btoa(binary);
	}

	function normalizeWorkerUrl(raw) {
		const trimmed = String(raw || '').trim() || defaultWorkerUrl;
		return trimmed.endsWith('/') ? trimmed : `${trimmed}/`;
	}

	container.innerHTML = `
		<h2>${escapeHtml(api.name || 'Sheer Data')}</h2>
		<p id="sheer-status">Loading saved configuration…</p>

		<div class="setting-row">
			<span class="setting-name">Active panel</span>
			<span class="setting-control">
				<select id="sheer-active-panel" disabled>
					<option value="reader">Reading Progress (testscreen.bmp)</option>
					<option value="horoscope">Daily Horoscope (horoscope.bmp)</option>
				</select>
			</span>
		</div>

		<h3>All Panels (Shared Settings)</h3>
		<div class="setting-row">
			<span class="setting-name">Worker URL</span>
			<span class="setting-control">
				<input id="sheer-worker-url" type="url" placeholder="https://sheer-data.lawgsy.workers.dev/" disabled>
			</span>
		</div>
		<div class="setting-row">
			<span class="setting-name">Timezone</span>
			<span class="setting-control">
				<input id="sheer-timezone" type="text" placeholder="e.g. Asia/Manila or UTC" disabled>
			</span>
		</div>
		<div class="setting-row">
			<span class="setting-name">Bayer matrix</span>
			<span class="setting-control">
				<select id="sheer-bayer-matrix" disabled>
					<option value="2x2">2x2 (fine micro-pattern)</option>
					<option value="4x4">4x4 (balanced)</option>
					<option value="8x8">8x8 (smooth shading)</option>
				</select>
			</span>
		</div>

		<div id="sheer-reader-panel">
			<h3>Reading Progress Settings</h3>
			<div class="setting-row">
				<span class="setting-name">Book cover</span>
				<span class="setting-control">
					<select id="sheer-show-cover" disabled>
						<option value="true">Show cover (OpenLibrary)</option>
						<option value="false">No cover (clean screen)</option>
					</select>
				</span>
			</div>
			<p>Uses your latest reading state and renders <code>testscreen.bmp</code> when Reading Progress is active.</p>
		</div>

		<div id="sheer-horoscope-panel" style="display:none;">
			<h3>Horoscope Settings</h3>
			<div class="setting-row">
				<span class="setting-name">Date of birth</span>
				<span class="setting-control">
					<input id="sheer-birth-date" type="date" disabled>
				</span>
			</div>
			<div class="setting-row">
				<span class="setting-name">Header label</span>
				<span class="setting-control">
					<input id="sheer-personal-header" type="text" placeholder="Personal Horoscope" disabled>
				</span>
			</div>
			<div class="setting-row">
				<span class="setting-name">Sign &amp; dates</span>
				<span class="setting-control">
					<select id="sheer-show-sign-dates" disabled>
						<option value="true">Show element &amp; dates</option>
						<option value="false">Show element only</option>
					</select>
				</span>
			</div>
			<p>Uses your birth date to pick a zodiac sign and renders <code>horoscope.bmp</code> when Daily Horoscope is active.</p>
		</div>

		<div class="setting-row">
			<button class="btn-small btn-add" id="sheer-save" type="button" disabled>Save settings</button>
			<button class="btn-small" id="sheer-sync-sleep" type="button" disabled>Save &amp; download /sleep.bmp</button>
		</div>
	`;

	const statusEl = document.getElementById('sheer-status');
	const activePanelEl = document.getElementById('sheer-active-panel');
	const workerUrlEl = document.getElementById('sheer-worker-url');
	const timezoneEl = document.getElementById('sheer-timezone');
	const bayerMatrixEl = document.getElementById('sheer-bayer-matrix');
	const readerPanelEl = document.getElementById('sheer-reader-panel');
	const horoscopePanelEl = document.getElementById('sheer-horoscope-panel');
	const showCoverEl = document.getElementById('sheer-show-cover');
	const birthDateEl = document.getElementById('sheer-birth-date');
	const personalHeaderEl = document.getElementById('sheer-personal-header');
	const showSignDatesEl = document.getElementById('sheer-show-sign-dates');
	const saveBtn = document.getElementById('sheer-save');
	const syncSleepBtn = document.getElementById('sheer-sync-sleep');

	let savedConfig = {};

	function setStatus(message) {
		statusEl.textContent = String(message);
	}

	function applyPanelVisibility(panel) {
		const isHoroscope = panel === 'horoscope';
		readerPanelEl.style.display = isHoroscope ? 'none' : '';
		horoscopePanelEl.style.display = isHoroscope ? '' : 'none';
	}

	async function loadConfig() {
		try {
			const response = await fetch(`/download?path=${encodeURIComponent(configPath)}`);
			if (!response.ok) return {};
			return await response.json();
		} catch {
			return {};
		}
	}

	async function persistConfig(nextConfig) {
		if (typeof api.writeFile === 'function') {
			await api.writeFile(configPath, b64(JSON.stringify(nextConfig, null, 2)));
		}
		savedConfig = nextConfig;
	}

	async function syncWorkerPanelState(cfg) {
		if (typeof api.relay !== 'function') return;
		const workerBase = normalizeWorkerUrl(cfg.worker_url).replace(/\/+$/, '');
		await api.relay(
			'POST',
			`${workerBase}/panel`,
			{ 'Content-Type': 'application/json' },
			JSON.stringify({
				activePanel: cfg.active_panel === 'horoscope' ? 'horoscope' : 'reader',
				global: {
					timezone: cfg.timezone || 'UTC',
					bayerMatrix: cfg.bayer_matrix || '4x4',
				},
				reader: {
					showCover: cfg.show_cover !== false,
				},
				horoscope: {
					birthDate: cfg.birth_date || '',
					personalHeader: cfg.personal_header || 'Personal Horoscope',
					showSignDates: cfg.show_sign_dates !== false,
				},
			}),
		);
	}

	async function downloadActiveBmp(cfg) {
		if (typeof api.fetchToSd !== 'function') {
			throw new Error('api.fetchToSd is unavailable');
		}
		const workerBase = normalizeWorkerUrl(cfg.worker_url).replace(/\/+$/, '');
		const endpoint = cfg.active_panel === 'horoscope' ? '/horoscope.bmp?force=1' : '/testscreen.bmp?force=1';
		await api.fetchToSd(`${workerBase}${endpoint}`, '/sleep.bmp', {});
	}

	function collectConfig() {
		const nextPanel = activePanelEl.value === 'horoscope' ? 'horoscope' : 'reader';
		return {
			...savedConfig,
			worker_url: normalizeWorkerUrl(workerUrlEl.value),
			worker_file: nextPanel === 'horoscope' ? 'horoscope.bmp' : 'testscreen.bmp',
			active_panel: nextPanel,
			timezone: String(timezoneEl.value || '').trim() || 'UTC',
			bayer_matrix: ['2x2', '4x4', '8x8'].includes(bayerMatrixEl.value) ? bayerMatrixEl.value : '4x4',
			show_cover: showCoverEl.value !== 'false',
			birth_date: String(birthDateEl.value || '').trim(),
			personal_header: String(personalHeaderEl.value || '').trim() || 'Personal Horoscope',
			show_sign_dates: showSignDatesEl.value !== 'false',
		};
	}

	async function handleSave(downloadBmp) {
		saveBtn.disabled = true;
		syncSleepBtn.disabled = true;
		setStatus('Saving panel settings…');
		try {
			const nextConfig = collectConfig();
			await persistConfig(nextConfig);
			await syncWorkerPanelState(nextConfig);
			if (downloadBmp) {
				setStatus('Downloading active panel to /sleep.bmp…');
				await downloadActiveBmp(nextConfig);
				setStatus(`Saved and updated /sleep.bmp (${nextConfig.active_panel}).`);
			} else {
				setStatus(`Saved ${nextConfig.active_panel} panel settings.`);
			}
		} catch (error) {
			setStatus(`Could not save panel settings: ${error && error.message ? error.message : String(error)}`);
		} finally {
			saveBtn.disabled = false;
			syncSleepBtn.disabled = false;
		}
	}

	if (typeof api.registerAction === 'function') {
		api.registerAction('selectReaderPanel', async () => {
			activePanelEl.value = 'reader';
			applyPanelVisibility('reader');
			await handleSave(true);
		});
		api.registerAction('selectHoroscopePanel', async () => {
			activePanelEl.value = 'horoscope';
			applyPanelVisibility('horoscope');
			await handleSave(true);
		});
	}

	activePanelEl.addEventListener('change', () => {
		applyPanelVisibility(activePanelEl.value);
	});
	saveBtn.addEventListener('click', () => handleSave(false));
	syncSleepBtn.addEventListener('click', () => handleSave(true));

	const loaded = await loadConfig();
	savedConfig = loaded && typeof loaded === 'object' ? loaded : {};

	const initialPanel =
		savedConfig.active_panel === 'horoscope' || savedConfig.worker_file === 'horoscope.bmp'
			? 'horoscope'
			: 'reader';

	activePanelEl.value = initialPanel;
	workerUrlEl.value = normalizeWorkerUrl(savedConfig.worker_url);
	timezoneEl.value = savedConfig.timezone || 'UTC';
	bayerMatrixEl.value = ['2x2', '4x4', '8x8'].includes(savedConfig.bayer_matrix)
		? savedConfig.bayer_matrix
		: '4x4';
	showCoverEl.value = savedConfig.show_cover === false ? 'false' : 'true';
	birthDateEl.value = savedConfig.birth_date || '';
	personalHeaderEl.value = savedConfig.personal_header || 'Personal Horoscope';
	showSignDatesEl.value = savedConfig.show_sign_dates === false ? 'false' : 'true';

	applyPanelVisibility(initialPanel);

	for (const el of [
		activePanelEl,
		workerUrlEl,
		timezoneEl,
		bayerMatrixEl,
		showCoverEl,
		birthDateEl,
		personalHeaderEl,
		showSignDatesEl,
		saveBtn,
		syncSleepBtn,
	]) {
		el.disabled = false;
	}

	setStatus(`Active panel: ${initialPanel === 'horoscope' ? 'Daily Horoscope' : 'Reading Progress'}.`);
});
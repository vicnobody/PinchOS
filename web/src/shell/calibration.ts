import {
  BEZEL_PRESETS,
  CREDIT_CARD_HEIGHT_MM,
  CREDIT_CARD_WIDTH_MM,
  calibrationFromCreditCard,
  cssPxPerMmFromPpi,
  estimateScreenMetrics,
  uniformEdges,
  type BezelPresetKey,
  type Edge,
  type SavedCalibration,
  type ScreenMetrics,
} from '@pinch-os/shared';

const STORAGE_KEY = 'pinch_os_calibration_v1';

export function loadSavedCalibration(): SavedCalibration | undefined {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as SavedCalibration;
    if (typeof parsed?.ppi === 'number' && parsed.ppi > 50 && parsed.bezelMm) {
      return parsed;
    }
  } catch {
    // ignore
  }
  return undefined;
}

export function saveCalibration(cal: SavedCalibration): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cal));
  } catch {
    // ignore
  }
}

export function readSafeAreaCssPx(): Record<Edge, number> {
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;top:env(safe-area-inset-top,0px);right:env(safe-area-inset-right,0px);' +
    'bottom:env(safe-area-inset-bottom,0px);left:env(safe-area-inset-left,0px);' +
    'visibility:hidden;pointer-events:none;';
  document.body.appendChild(probe);
  const style = window.getComputedStyle(probe);
  const result: Record<Edge, number> = {
    T: parseFloat(style.top) || 0,
    R: parseFloat(style.right) || 0,
    B: parseFloat(style.bottom) || 0,
    L: parseFloat(style.left) || 0,
  };
  probe.remove();
  return result;
}

export function measureViewportScreen(
  container: HTMLElement,
  override?: { widthMm: number; heightMm: number; bezelMm?: number }
): ScreenMetrics {
  const rect = container.getBoundingClientRect();
  const cssWidth = Math.max(120, rect.width || window.innerWidth);
  const cssHeight = Math.max(160, rect.height || window.innerHeight);
  const dpr = window.devicePixelRatio || 1;

  if (override) {
    const pxPerMm = cssWidth / override.widthMm;
    const ppi = pxPerMm * dpr * 25.4;
    return {
      widthMm: override.widthMm,
      heightMm: override.heightMm,
      cssWidth,
      cssHeight,
      dpr,
      ppi,
      calibrated: true,
      bezelMm: uniformEdges(override.bezelMm ?? 2.0),
      safeAreaMm: uniformEdges(0),
    };
  }

  const saved = loadSavedCalibration();
  const isTouch = 'ontouchstart' in window || navigator.maxTouchPoints > 0;
  return estimateScreenMetrics({
    cssWidth,
    cssHeight,
    dpr,
    isTouch,
    savedCalibration: saved,
    safeAreaCssPx: readSafeAreaCssPx(),
  });
}

/**
 * 1-step ISO ID-1 Credit-Card Physical Calibration Modal (Spec §3)
 */
export function openCalibrationModal(
  currentMetrics: ScreenMetrics,
  onSave: (cal: SavedCalibration) => void
): void {
  const existing = document.getElementById('pinch-cal-modal');
  if (existing) existing.remove();

  const dpr = window.devicePixelRatio || 1;
  const saved = loadSavedCalibration();
  const currentPxPerMm = cssPxPerMmFromPpi(currentMetrics.ppi, dpr);
  let boxCssWidth = Math.round(
    Math.min(Math.max(currentPxPerMm * CREDIT_CARD_WIDTH_MM, 160), Math.min(window.innerWidth - 72, 420))
  );
  let selectedPreset: BezelPresetKey = saved?.preset ?? 'bare';

  const backdrop = document.createElement('div');
  backdrop.id = 'pinch-cal-modal';
  backdrop.className = 'modal-backdrop';

  const renderCardSize = (el: HTMLElement, metaEl: HTMLElement) => {
    const ratio = CREDIT_CARD_HEIGHT_MM / CREDIT_CARD_WIDTH_MM;
    el.style.width = `${boxCssWidth}px`;
    el.style.height = `${Math.round(boxCssWidth * ratio)}px`;
    const { cssPxPerMm, ppi } = calibrationFromCreditCard(boxCssWidth, dpr);
    const wMm = (window.innerWidth / cssPxPerMm).toFixed(1);
    const hMm = (window.innerHeight / cssPxPerMm).toFixed(1);
    metaEl.textContent = `估計螢幕尺寸：${wMm} × ${hMm} mm（${Math.round(ppi)} PPI · ${cssPxPerMm.toFixed(2)} px/mm）`;
  };

  backdrop.innerHTML = `
    <div class="modal-card">
      <h2>實體尺寸校準（信用卡）</h2>
      <p>
        將一張實體信用卡或悠遊卡（85.6 × 54.0 mm）平貼在下方藍框上，
        拖動滑桿直到外框與卡片等寬，讓兩支手機的毫米尺寸 1:1 精準對齊。
      </p>
      <div class="card-preview-stage">
        <div class="credit-card-outline" id="cal-card-box">
          <div style="display:flex;justify-content:space-between;font-weight:700;">
            <span>PINCH ID-1</span>
            <span>85.6 mm</span>
          </div>
          <div style="font-size:10px;opacity:0.8;">將實體卡片貼齊此框</div>
        </div>
      </div>
      <input
        id="cal-slider"
        class="range-slider"
        type="range"
        min="150"
        max="${Math.max(360, Math.min(window.innerWidth - 52, 460))}"
        step="1"
        value="${boxCssWidth}"
      />
      <div id="cal-meta" style="font-size:12px;color:#67e8f9;margin:8px 0 14px;text-align:center;"></div>
      <div style="font-size:12px;color:#94a3b8;font-weight:600;margin-bottom:4px;">手機邊框 / 保護殼厚度</div>
      <div class="preset-row" id="cal-presets">
        ${(Object.keys(BEZEL_PRESETS) as BezelPresetKey[])
          .map(
            (key) => `
          <button type="button" class="preset-btn ${key === selectedPreset ? 'active' : ''}" data-preset="${key}">
            ${BEZEL_PRESETS[key].label}
          </button>
        `
          )
          .join('')}
      </div>
      <div class="btn-row" style="justify-content:flex-end;">
        <button type="button" class="btn btn-ghost" id="cal-cancel">取消</button>
        <button type="button" class="btn btn-primary" style="width:auto;padding:10px 20px;" id="cal-save">儲存校準</button>
      </div>
    </div>
  `;

  document.body.appendChild(backdrop);

  const cardBox = backdrop.querySelector('#cal-card-box') as HTMLElement;
  const metaEl = backdrop.querySelector('#cal-meta') as HTMLElement;
  const slider = backdrop.querySelector('#cal-slider') as HTMLInputElement;
  const presetsWrap = backdrop.querySelector('#cal-presets') as HTMLElement;

  renderCardSize(cardBox, metaEl);

  slider.addEventListener('input', () => {
    boxCssWidth = Number(slider.value);
    renderCardSize(cardBox, metaEl);
  });

  presetsWrap.addEventListener('click', (e) => {
    const btn = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-preset]');
    if (!btn) return;
    selectedPreset = btn.dataset.preset as BezelPresetKey;
    presetsWrap.querySelectorAll('.preset-btn').forEach((b) => b.classList.remove('active'));
    btn.classList.add('active');
  });

  backdrop.querySelector('#cal-cancel')?.addEventListener('click', () => backdrop.remove());
  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) backdrop.remove();
  });

  backdrop.querySelector('#cal-save')?.addEventListener('click', () => {
    const { ppi } = calibrationFromCreditCard(boxCssWidth, dpr);
    const bezel = BEZEL_PRESETS[selectedPreset].mm;
    const cal: SavedCalibration = {
      ppi,
      bezelMm: uniformEdges(bezel),
      preset: selectedPreset,
    };
    saveCalibration(cal);
    onSave(cal);
    backdrop.remove();
  });
}

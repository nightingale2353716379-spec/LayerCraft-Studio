/**
 * LayerCraft Studio · 全局商业级自定义下拉菜单引擎
 * 彻底替代 Windows / Chromium 在深色模式下刺眼的原生白底 <select> 下拉框，
 * 100% 保持原 <select> 的 DOM id / .value / .options / .disabled / onchange 零破坏兼容！
 */

const CHEVRON_SVG = `<svg class="lc-sel-chev" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>`;
const CHECK_SVG = `<svg class="lc-sel-chk" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>`;

let activeSelect = null;
let activeTrigger = null;
let popoverEl = null;
let valueHookInstalled = false;

function installSelectValueHook() {
  if (valueHookInstalled) return;
  valueHookInstalled = true;
  const desc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  if (!desc || !desc.set) return;
  Object.defineProperty(HTMLSelectElement.prototype, 'value', {
    configurable: true,
    enumerable: desc.enumerable,
    get() {
      return desc.get.call(this);
    },
    set(v) {
      desc.set.call(this, v);
      this._lcSyncTrigger?.();
    },
  });
}

function ensurePopover() {
  if (popoverEl) return popoverEl;
  popoverEl = document.createElement('div');
  popoverEl.id = 'lcSelectPopover';
  popoverEl.className = 'lc-select-popover';
  popoverEl.setAttribute('role', 'listbox');
  popoverEl.hidden = true;
  document.body.appendChild(popoverEl);

  window.addEventListener('pointerdown', (ev) => {
    if (!popoverEl || popoverEl.hidden) return;
    if (popoverEl.contains(ev.target)) return;
    if (activeTrigger && activeTrigger.contains(ev.target)) return;
    closeSelectPopover();
  }, true);

  window.addEventListener('keydown', (ev) => {
    if (!popoverEl || popoverEl.hidden || !activeSelect) return;
    if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();
      const trig = activeTrigger;
      closeSelectPopover();
      trig?.focus?.();
      return;
    }
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      ev.preventDefault();
      const items = [...popoverEl.querySelectorAll('.lc-sel-opt:not([disabled])')];
      if (!items.length) return;
      const curIdx = items.findIndex((el) => el.classList.contains('is-focused'));
      const nextIdx = curIdx < 0
        ? Math.max(0, items.findIndex((el) => el.classList.contains('is-selected')))
        : (curIdx + (ev.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      items.forEach((el, i) => el.classList.toggle('is-focused', i === nextIdx));
      items[nextIdx]?.scrollIntoView({ block: 'nearest' });
      return;
    }
    if (ev.key === 'Enter') {
      const focused = popoverEl.querySelector('.lc-sel-opt.is-focused:not([disabled])');
      if (focused) {
        ev.preventDefault();
        focused.click();
      }
    }
  }, true);

  window.addEventListener('resize', () => closeSelectPopover());
  window.addEventListener('scroll', (ev) => {
    if (!popoverEl || popoverEl.hidden) return;
    if (ev.target && popoverEl.contains(ev.target)) return;
    closeSelectPopover();
  }, true);

  return popoverEl;
}

export function closeSelectPopover() {
  if (popoverEl) {
    popoverEl.hidden = true;
    popoverEl.innerHTML = '';
  }
  if (activeTrigger) {
    activeTrigger.classList.remove('is-open');
    activeTrigger.setAttribute('aria-expanded', 'false');
  }
  activeSelect = null;
  activeTrigger = null;
}

function openSelectPopover(sel, trigger) {
  if (sel.disabled) return;
  if (activeSelect === sel && popoverEl && !popoverEl.hidden) {
    closeSelectPopover();
    return;
  }
  closeSelectPopover();
  const pop = ensurePopover();
  activeSelect = sel;
  activeTrigger = trigger;
  trigger.classList.add('is-open');
  trigger.setAttribute('aria-expanded', 'true');

  pop.innerHTML = '';
  const opts = [...sel.options];
  const curVal = sel.value;

  for (let i = 0; i < opts.length; i++) {
    const opt = opts[i];
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lc-sel-opt';
    btn.setAttribute('role', 'option');
    if (opt.disabled) btn.disabled = true;
    const isSelected = opt.value === curVal && (i === sel.selectedIndex || sel.selectedIndex < 0);
    if (isSelected) {
      btn.classList.add('is-selected', 'is-focused');
      btn.setAttribute('aria-selected', 'true');
    }
    btn.innerHTML = `<span class="lc-sel-opt-label"></span>${isSelected ? CHECK_SVG : '<span class="lc-sel-chk-ph"></span>'}`;
    btn.querySelector('.lc-sel-opt-label').textContent = opt.textContent || opt.label || '';
    btn.onclick = (ev) => {
      ev.stopPropagation();
      if (opt.disabled) return;
      const changed = sel.selectedIndex !== i || sel.value !== opt.value;
      sel.selectedIndex = i;
      sel.value = opt.value;
      closeSelectPopover();
      if (changed) {
        sel.dispatchEvent(new Event('input', { bubbles: true }));
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }
      trigger.focus();
    };
    pop.appendChild(btn);
  }

  // 先显示再智能定位（避免超出底部或右侧视口边界）
  pop.style.left = '-9999px';
  pop.style.top = '-9999px';
  pop.hidden = false;

  const rect = trigger.getBoundingClientRect();
  const minW = Math.max(rect.width, 148);
  pop.style.minWidth = `${Math.round(minW)}px`;
  pop.style.maxWidth = `${Math.min(380, window.innerWidth - 16)}px`;

  const popRect = pop.getBoundingClientRect();
  const spaceBelow = window.innerHeight - rect.bottom - 10;
  const spaceAbove = rect.top - 10;
  const openUp = spaceBelow < popRect.height && spaceAbove > spaceBelow;

  const top = openUp
    ? Math.max(8, rect.top - Math.min(popRect.height, spaceAbove) - 4)
    : Math.min(window.innerHeight - popRect.height - 8, rect.bottom + 4);
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - popRect.width - 8));

  pop.style.left = `${Math.round(left)}px`;
  pop.style.top = `${Math.round(top)}px`;

  const selItem = pop.querySelector('.lc-sel-opt.is-selected');
  if (selItem) selItem.scrollIntoView({ block: 'nearest' });
}

function enhanceOneSelect(sel) {
  if (!sel || sel.dataset.lcCustomSelect === '1') return;
  if (sel.classList.contains('sr-select') || sel.dataset.nativeSelect === '1') return;
  if (sel.multiple || Number(sel.size) > 1) return;

  sel.dataset.lcCustomSelect = '1';
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'lc-select-trigger';
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');

  // 透传关键尺寸与语义类，保证顶栏工程选择、混合模式、设置表单宽高 100% 贴合原布局
  if (sel.classList.contains('ut-proj-sel') || sel.classList.contains('proj-select')) {
    trigger.classList.add('is-proj-sel');
  }
  if (sel.classList.contains('form-input')) {
    trigger.classList.add('is-form-sel');
  }
  if (sel.classList.contains('mini-select') || sel.classList.contains('hud-select') || sel.closest('.float-hud-stack')) {
    trigger.classList.add('is-compact-sel');
  }
  if (sel.style.width) trigger.style.width = sel.style.width;
  if (sel.style.minWidth) trigger.style.minWidth = sel.style.minWidth;
  if (sel.style.flex) trigger.style.flex = sel.style.flex;

  trigger.innerHTML = `<span class="lc-sel-text"></span>${CHEVRON_SVG}`;
  const textEl = trigger.querySelector('.lc-sel-text');

  const sync = () => {
    const selectedOpt = sel.options[sel.selectedIndex] || [...sel.options].find((o) => o.value === sel.value) || sel.options[0];
    const txt = selectedOpt ? (selectedOpt.textContent || selectedOpt.label || '') : '请选择';
    textEl.textContent = txt.trim();
    trigger.title = sel.title || txt.trim();
    trigger.disabled = !!sel.disabled;
    trigger.hidden = !!sel.hidden || sel.style.display === 'none';
  };

  sel._lcSyncTrigger = sync;
  sel._lcTrigger = trigger;

  sel.classList.add('lc-native-select-hidden');
  sel.insertAdjacentElement('afterend', trigger);

  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    openSelectPopover(sel, trigger);
  });

  sel.addEventListener('change', sync);
  sel.addEventListener('input', sync);

  // 自动监听 options 列表变动、disabled 与 hidden 属性变更
  const mo = new MutationObserver(sync);
  mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'style', 'title'] });
  sync();
}

export function initCustomSelects(root = document) {
  installSelectValueHook();
  root.querySelectorAll('select').forEach(enhanceOneSelect);

  // 监听后续动态插入到 DOM 的弹窗或动态列表中的 <select>
  if (root === document && !document._lcSelectMo) {
    const docMo = new MutationObserver((muts) => {
      for (const m of muts) {
        for (const node of m.addedNodes) {
          if (node.nodeType !== 1) continue;
          if (node.tagName === 'SELECT') enhanceOneSelect(node);
          else if (node.querySelectorAll) node.querySelectorAll('select').forEach(enhanceOneSelect);
        }
      }
    });
    docMo.observe(document.body, { childList: true, subtree: true });
    document._lcSelectMo = docMo;
  }
}

export function syncAllCustomSelects() {
  document.querySelectorAll('select[data-lc-custom-select="1"]').forEach((sel) => sel._lcSyncTrigger?.());
}

import { CircleHalfIcon, MoonIcon, SunIcon } from '@phosphor-icons/react';
import { useId, useLayoutEffect, useState } from 'react';
import type { MailResult, MailTheme } from '../shared/mail';
import { mailError, mailRequest } from './mail-ui';
import './appearance.css';

const themeChoices = [
  { value: 'light', label: '白昼', Icon: SunIcon },
  { value: 'dark', label: '黑夜', Icon: MoonIcon },
] as const;

const pointerSurface = '.titlebar, .list-scroll:has(.empty-state)';

export function AppearanceMenu({ theme, performanceMode, onThemeChange, onPerformanceModeChange }: {
  theme: MailTheme;
  performanceMode: boolean;
  onThemeChange: (theme: MailTheme) => void;
  onPerformanceModeChange: (enabled: boolean) => void;
}) {
  const popoverId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  useLayoutEffect(() => {
    document.documentElement.dataset.performanceMode = String(performanceMode);
    if (performanceMode) return;

    const pointerEffects = window.matchMedia(
      '(prefers-reduced-motion: no-preference) and (any-hover: hover) and (any-pointer: fine) and (forced-colors: none)',
    );
    let listeners: AbortController | undefined;
    let illuminated: HTMLElement | null = null;
    let ripple: HTMLElement | undefined;

    function clearGlow() {
      if (illuminated) delete illuminated.dataset.pointerGlow;
      illuminated = null;
    }

    function followPointer(event: PointerEvent) {
      if (event.pointerType === 'touch') return;
      const surface = (event.target as Element).closest<HTMLElement>(pointerSurface);
      if (illuminated !== surface) clearGlow();
      if (!surface) return;
      illuminated = surface;
      const bounds = surface.getBoundingClientRect();
      surface.style.setProperty('--glow-x', `${event.clientX - bounds.left}px`);
      surface.style.setProperty('--glow-y', `${event.clientY - bounds.top}px`);
      surface.dataset.pointerGlow = '';
    }

    function showRipple(event: PointerEvent) {
      if (event.pointerType === 'touch' || event.button !== 0) return;
      const surface = (event.target as Element).closest<HTMLElement>(pointerSurface);
      if (!surface) return;
      const bounds = surface.getBoundingClientRect();
      ripple?.remove();
      const next = document.createElement('span');
      next.className = 'appearance-ripple';
      next.setAttribute('aria-hidden', 'true');
      next.style.setProperty('--ripple-x', `${event.clientX - bounds.left}px`);
      next.style.setProperty('--ripple-y', `${event.clientY - bounds.top}px`);
      next.addEventListener('animationend', () => next.remove(), { once: true });
      next.addEventListener('animationcancel', () => next.remove(), { once: true });
      surface.append(next);
      ripple = next;
    }

    function stopPointerEffects() {
      listeners?.abort();
      clearGlow();
      ripple?.remove();
    }

    function updatePointerEffects() {
      stopPointerEffects();
      if (!pointerEffects.matches) return;
      listeners = new AbortController();
      const options = { passive: true, signal: listeners.signal };
      document.addEventListener('pointermove', followPointer, options);
      document.addEventListener('pointerdown', showRipple, options);
      document.addEventListener('pointerout', (event) => {
        if (!event.relatedTarget) clearGlow();
      }, options);
      window.addEventListener('blur', clearGlow, options);
    }

    updatePointerEffects();
    pointerEffects.addEventListener('change', updatePointerEffects);
    return () => {
      pointerEffects.removeEventListener('change', updatePointerEffects);
      stopPointerEffects();
    };
  }, [performanceMode]);

  async function save<T>(next: T, request: (value: T) => Promise<MailResult<null>>, onSaved: (value: T) => void) {
    if (pending) return;
    setPending(true);
    setError('');
    try {
      await mailRequest(request(next));
      onSaved(next);
    } catch (cause) {
      setError(mailError(cause, '无法保存外观设置，请重试。'));
    } finally {
      setPending(false);
    }
  }

  return (
    <>
      <button type="button" className="appearance-trigger" popoverTarget={popoverId}
        aria-label="外观" aria-haspopup="dialog" title="外观">
        <CircleHalfIcon size={18} aria-hidden="true" />
        <span>外观</span>
      </button>
      <div id={popoverId} className="appearance-popover" popover="auto" role="dialog" aria-label="外观"
        aria-busy={pending || undefined}
        onToggle={(event) => {
          if (event.newState === 'open') event.currentTarget.querySelector<HTMLInputElement>('input:checked')?.focus();
        }}>
        <fieldset className="appearance-themes">
          <legend>主题</legend>
          {themeChoices.map(({ value, label, Icon }) => (
            <label className="appearance-theme" key={value}>
              <input type="radio" name={`${popoverId}-theme`} value={value} checked={theme === value}
                aria-disabled={pending || undefined}
                onChange={() => void save(value, window.mailManager.setTheme, onThemeChange)} />
              <Icon size={17} aria-hidden="true" />
              <span>{label}</span>
            </label>
          ))}
        </fieldset>
        <label className="appearance-performance">
          <span>性能模式</span>
          <input type="checkbox" role="switch" checked={performanceMode} aria-disabled={pending || undefined}
            onChange={(event) => void save(event.currentTarget.checked, window.mailManager.setPerformanceMode, onPerformanceModeChange)} />
          <span className="appearance-switch-track" aria-hidden="true" />
        </label>
        {error && <p className="form-error" role="alert">{error}</p>}
      </div>
    </>
  );
}

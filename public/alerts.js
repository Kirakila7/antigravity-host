import { tr } from './i18n.js';
import { $, icon, pref, savePref, notify } from './ui.js';

export function createAlerts(openSession) {
  const bell = $('#bellBtn');
  let enabled = pref('completion_alerts', 'false') === 'true';
  let system = pref('system_alerts', 'false') === 'true';
  let audio;
  function paint() {
    bell.setAttribute('aria-pressed', String(enabled));
    bell.title = enabled ? tr('Mute completion alerts') : tr('Enable completion alerts');
    bell.innerHTML = icon(enabled ? 'bell' : 'bell-off');
  }
  // Browsers require a gesture to unlock audio, including after reloading with alerts enabled.
  function unlock() {
    if (!enabled) return;
    try {
      const Context = window.AudioContext || window.webkitAudioContext;
      if (!Context) return;
      audio ??= new Context();
      if (audio.state !== 'running') audio.resume().catch(() => {});
    } catch { /* System alerts can still work without audio. */ }
  }
  function toggle() {
    enabled = !enabled;
    savePref('completion_alerts', String(enabled));
    paint();
    unlock();
  }
  function ping() {
    if (audio?.state !== 'running') return;
    const time = audio.currentTime, oscillator = audio.createOscillator(), gain = audio.createGain();
    oscillator.frequency.setValueAtTime(660, time);
    oscillator.frequency.exponentialRampToValueAtTime(880, time + .12);
    gain.gain.setValueAtTime(.0001, time);
    gain.gain.exponentialRampToValueAtTime(.055, time + .015);
    gain.gain.exponentialRampToValueAtTime(.0001, time + .23);
    oscillator.connect(gain).connect(audio.destination);
    oscillator.onended = () => { oscillator.disconnect(); gain.disconnect(); };
    oscillator.start(time);
    oscillator.stop(time + .24);
  }
  async function toggleSystem() {
    if (system && Notification.permission === 'granted') system = false;
    else {
      const permission = Notification.permission === 'default' ? await Notification.requestPermission() : Notification.permission;
      system = permission === 'granted';
      if (system && !enabled) toggle();
      if (!system) notify(tr('Browser notifications are disabled in this browser’s site settings.'));
    }
    savePref('system_alerts', String(system));
  }
  async function completed({ session, messageId }, activeId) {
    if (!enabled) return;
    const message = session.messages.find(m => m.id === messageId);
    if (!message || message.status === 'stopped') return;
    const pending = message.approval?.status === 'pending';
    const background = document.hidden || session.id !== activeId;
    if (!background && !pending) return;
    ping();
    if (!background || !system || window.Notification?.permission !== 'granted') return;
    const title = pending ? tr('Plan awaiting approval') : message.status === 'error' ? tr('Run failed') : tr('Run complete');
    const data = { sessionId: session.id, messageId: message.id };
    const options = { body: session.title, tag: message.id, icon: '/icon-192.png', data, silent: true };
    try {
      const sw = await navigator.serviceWorker?.getRegistration();
      if (sw?.active) await sw.showNotification(title, options);
      else {
        const alert = new Notification(title, options);
        alert.onclick = () => { window.focus(); openSession(data.sessionId, data.messageId); alert.close(); };
      }
    } catch { /* Permission and platform support can change while the page is open. */ }
  }
  bell.onclick = toggle;
  document.addEventListener('pointerdown', unlock, { passive: true });
  document.addEventListener('keydown', unlock);
  navigator.serviceWorker?.addEventListener('message', e => {
    if (e.data?.type === 'open-session') openSession(e.data.sessionId, e.data.messageId);
  });
  paint();
  return { completed, paint, actions: () => window.Notification?.requestPermission && window.isSecureContext ? [{
    label: system && Notification.permission === 'granted' ? tr('Disable browser notifications') : tr('Enable browser notifications'),
    detail: tr('Completion alerts on this device'), glyph: 'bell', run: toggleSystem,
  }] : [] };
}

// Shared read-only rows and cards for the Authentication configuration pages.
import { el } from '../ui.js';

export function configRow(item) {
  const value = typeof item.on === 'boolean'
    ? el('span', { class: `badge${item.on ? ' ok' : ''}`, text: item.value })
    : el('div', { class: 'config-value mono', text: item.value });
  return el('div', { class: 'config-row' },
    el('div', {}, el('div', { text: item.label }),
      item.env ? el('code', { class: 'field-hint', text: item.env }) : el('span', { class: 'field-hint', text: 'Fixed in this server' })),
    value);
}

export function configCard(title, rows, note) {
  return el('section', { class: 'config-card', 'aria-label': title },
    el('h2', { class: 'state-title', text: title }),
    note ? el('p', { class: 'muted', text: note }) : null,
    ...(rows || []).map(configRow));
}

export function renderCards(cards) {
  return (cards || []).map((c) => configCard(c.title, c.rows || [], c.note || ''));
}

// Bloodbase icons: simple line drawings on a 20 unit grid, drawn for this dashboard.
const PATHS = {
  brand: ['M3 3h14v14H3z', 'M10 3v14', 'M3 10h14'],
  overview: ['M3 9l7-6 7 6', 'M5 8v9h10V8'],
  editor: ['M3 4h14v12H3z', 'M3 8h14', 'M8 8v8'],
  view: ['M2 10c2-4 5-5 8-5s6 1 8 5c-2 4-5 5-8 5s-6-1-8-5z', 'M10 8a2 2 0 100 4 2 2 0 000-4z'],
  sql: ['M4 5l5 5-5 5', 'M11 15h5'],
  database: ['M4 5c0-1.4 2.7-2.5 6-2.5s6 1.100 6 2.500-2.700 2.500-6 2.500S4 6.400 4 5z', 'M4 5v10c0 1.400 2.700 2.500 6 2.500s6-1.100 6-2.500V5', 'M4 10c0 1.400 2.700 2.500 6 2.500s6-1.100 6-2.500'],
  auth: ['M5 9h10v8H5z', 'M7 9V6.500a3 3 0 016 0V9'],
  storage: ['M3 5h5l2 2h7v9H3z'],
  functions: ['M7 4L3 10l4 6', 'M13 4l4 6-4 6'],
  realtime: ['M3 10h3l2-5 4 10 2-5h3'],
  advisors: ['M10 3a5 5 0 013 9v2H7v-2a5 5 0 013-9z', 'M8 17h4'],
  observability: ['M3 17h14', 'M5 17v-6', 'M10 17V4', 'M15 17V8'],
  logs: ['M3 4h14', 'M3 8h14', 'M3 12h9', 'M3 16h12'],
  integrations: ['M3 3h6v6H3z', 'M11 11h6v6h-6z', 'M14 3v6', 'M11 6h6', 'M3 11h6v6H3z'],
  settings: ['M3 6h8', 'M15 6h2', 'M13 4v4', 'M3 14h2', 'M9 14h8', 'M7 12v4'],
  search: ['M9 3a6 6 0 100 12A6 6 0 009 3z', 'M13.500 13.500L17 17'],
  plus: ['M10 4v12', 'M4 10h12'],
  x: ['M5 5l10 10', 'M15 5L5 15'],
  down: ['M5 8l5 5 5-5'],
  left: ['M12 5l-5 5 5 5'],
  right: ['M8 5l5 5-5 5'],
  dots: ['M10 4.500v.100', 'M10 10v.100', 'M10 15.400v.100'],
  help: ['M10 2.500a7.500 7.500 0 100 15 7.500 7.500 0 000-15z', 'M7.800 8a2.200 2.200 0 113 2c-.600.300-.800.700-.800 1.500', 'M10 14v.100'],
  bell: ['M5 14V9a5 5 0 0110 0v5l1.500 1.500h-13z', 'M8.500 17.500h3'],
  user: ['M10 3a3.200 3.200 0 100 6.400A3.200 3.200 0 0010 3z', 'M4 17c0-3.300 2.700-5.500 6-5.500s6 2.200 6 5.500'],
  users: ['M7 4a2.500 2.500 0 100 5 2.500 2.500 0 000-5z', 'M2.500 16c0-2.700 2-4.500 4.500-4.500s4.500 1.800 4.500 4.500', 'M13.500 5a2.200 2.200 0 010 4.400', 'M13.500 11.500c2.200 0 4 1.600 4 4'],
  plug: ['M7 3v4', 'M13 3v4', 'M5 7h10v2a5 5 0 01-10 0z', 'M10 14v3'],
  menu: ['M3 5h14', 'M3 10h14', 'M3 15h14'],
  panel: ['M3 4h14v12H3z', 'M8 4v12'],
  key: ['M7 10a3.500 3.500 0 100 .100z', 'M10.500 10H17v3', 'M14 10v2.500'],
  link: ['M8 12l4-4', 'M9 6l2-2a3 3 0 014.500 4.500l-2 2', 'M11 14l-2 2a3 3 0 01-4.500-4.500l2-2'],
  refresh: ['M16 10a6 6 0 11-2-4.500', 'M16 3v4h-4'],
  filter: ['M3 4h14l-5.500 6.500V16l-3-1.500v-4z'],
  sort: ['M6 4v12', 'M3 13l3 3 3-3', 'M14 16V4', 'M11 7l3-3 3 3'],
  expand: ['M11 4h5v5', 'M16 4l-5 5', 'M9 16H4v-5', 'M4 16l5-5'],
  shield: ['M10 2l6 3v5c0 4-2.500 6.500-6 8-3.500-1.500-6-4-6-8V5z'],
  globe: ['M10 3a7 7 0 100 14 7 7 0 000-14z', 'M3 10h14', 'M10 3c4 4 4 10 0 14-4-4-4-10 0-14z'],
  check: ['M4 10.5l4 4 8-9'],
  arrow: ['M4 10h12', 'M11 5l5 5-5 5'],
  page: ['M5 3h6l4 4v10H5z', 'M11 3v4h4', 'M7 11h6', 'M7 14h4']
};

export function icon(name, cls) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', cls || (name === 'brand' ? 'brand-mark' : 'glyph'));
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', name === 'dots' ? '2.6' : '1.5');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of PATHS[name] || PATHS.editor) {
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

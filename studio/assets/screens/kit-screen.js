// The component kit page (#/kit, also /_kit): for looking at the parts, not in the menus.
import { kitPage } from '../kit.js';

export default {
  id: 'kit',
  title: 'Component kit',
  mount(ctx) {
    const page = kitPage((item) => { if (item.go) location.hash = item.go.replace(/^#/, ''); });
    ctx.main.append(page);
    return { destroy() { page.destroy?.(); } };
  }
};

// Measures nested rounded corners across the app. For each rounded element,
// finds the nearest rounded ancestor whose matching corner it sits close to,
// and reports outer radius, border, gap (padding) and the rule's inner radius.
const { chromium, devices } = require('playwright');
const fs = require('fs');
const B = 'http://localhost:3210';
const ROUTES = ['/cash','/cash/new','/dashboard','/events','/expenses','/inventory','/inventory/counts','/inventory/new','/inventory/variance','/labor','/labor/employees','/labor/report','/purchasing','/purchasing/invoices','/purchasing/invoices/new','/purchasing/new','/purchasing/order','/recipes','/reports','/sales','/settings','/settings/exports','/settings/integrations','/settings/users',
  '/settings/business','/settings/overview-cards','/settings/imported-data','/settings/square','/settings/email-invoices','/settings/events','/settings/locations','/settings/items-categories','/settings/premix-cost','/settings/pin-lock','/settings/ai','/settings/danger-zone','/settings/transparency','/settings/cost-of-goods','/recipes/r1','/inventory/i1'];

(async () => {
  const b = await chromium.launch();
  const c = await b.newContext({ ...devices['iPhone 13'], serviceWorkers: 'block' });
  const p = await c.newPage();
  await p.goto(B + '/login');
  await p.fill('input[type=email]', 'owner@demo.test'); await p.fill('input[type=password]', 'demo1234');
  await p.click('button[type=submit]'); await p.waitForURL(/dashboard/);
  const inv = await (async () => { await p.goto(B + '/purchasing/invoices'); return p.locator('a[href^="/purchasing/invoices/c"], a[href^="/purchasing/invoices/inv"]').first().getAttribute('href').catch(() => null); })();
  const ev = '/events/ev5';
  const routes = [...ROUTES, ev, ...(inv ? [inv] : [])];
  const pairs = new Map();
  const measure = () => p.evaluate(() => {
    const px = (v) => parseFloat(v) || 0;
    const sig = (el) => {
      const cls = (el.getAttribute('class') || '').split(/\s+/).filter((k) => /rounded|^p[xytblr]?-|border|bg-|^h-|^w-/.test(k)).slice(0, 8).join(' ');
      return `${el.tagName.toLowerCase()}${el.getAttribute('role') ? `[${el.getAttribute('role')}]` : ''} ${cls}`.trim();
    };
    const out = [];
    for (const el of document.querySelectorAll('body *')) {
      const cs = getComputedStyle(el);
      const r = px(cs.borderTopLeftRadius);
      if (!r || cs.display === 'none' || cs.visibility === 'hidden') continue;
      const rb = el.getBoundingClientRect();
      if (rb.width < 8 || rb.height < 8) continue;
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        const as = getComputedStyle(a);
        const R = px(as.borderTopLeftRadius);
        if (!R) continue;
        const ab = a.getBoundingClientRect();
        const bw = px(as.borderTopWidth);
        // gap from the parent's inner (border) edge to the child, at the top-left and top-right corners
        const gl = rb.left - ab.left - bw, gt = rb.top - ab.top - bw, gr = ab.right - rb.right - bw;
        const gap = Math.max(0, Math.min(gt, Math.min(gl, gr)));
        // Only a corner that shares the parent's corner region is "nested" in the sense that matters.
        if (gt < R && (gl < R || gr < R) && gt >= -0.5) {
          const visibleParent = as.backgroundColor !== 'rgba(0, 0, 0, 0)' || bw > 0 || as.boxShadow !== 'none';
          const visibleChild = cs.backgroundColor !== 'rgba(0, 0, 0, 0)' || px(cs.borderTopWidth) > 0;
          if (visibleParent && visibleChild) out.push({ parent: sig(a), child: sig(el), R, bw, gap: Math.round(gap * 10) / 10, r, rbH: Math.round(rb.height), abH: Math.round(ab.height) });
        }
        break;
      }
    }
    return out;
  });
  const add = (rows, tag) => { for (const row of rows) { const k = row.parent + ' >> ' + row.child; if (!pairs.has(k)) pairs.set(k, { ...row, routes: [tag] }); } };
  for (const r of routes) {
    try { await p.goto(B + r); await p.waitForTimeout(600); } catch { continue; }
    for (const sel of ['[aria-haspopup=menu]', '[role=combobox]', '[aria-haspopup=dialog]']) {
      const t = p.locator(sel).filter({ visible: true });
      const n = Math.min(await t.count(), 2);
      for (let i = 0; i < n; i++) {
        try {
          await t.nth(i).click({ timeout: 1500 }); await p.waitForTimeout(350);
          // make menu items visible as surfaces: focus the first one so it gets its highlight
          await p.keyboard.press('ArrowDown').catch(() => {}); await p.waitForTimeout(100);
          add(await measure(), r + ' ' + sel);
          await p.keyboard.press('Escape'); await p.waitForTimeout(200);
        } catch {}
      }
    }
    // open the common overlays too
    for (const row of await measure()) {
      const k = row.parent + ' >> ' + row.child;
      if (!pairs.has(k)) pairs.set(k, { ...row, routes: [r] }); else if (pairs.get(k).routes.length < 3) pairs.get(k).routes.push(r);
    }
  }
  // overlays: a dropdown, a dialog
  try {
    await p.goto(B + '/dashboard'); await p.waitForTimeout(500);
    await p.getByRole('button', { name: /Change which event/ }).first().click(); await p.waitForTimeout(300);
    for (const row of await measure()) { const k = row.parent + ' >> ' + row.child; if (!pairs.has(k)) pairs.set(k, { ...row, routes: ['dropdown'] }); }
    await p.keyboard.press('Escape');
    await p.goto(B + '/settings/events'); await p.waitForTimeout(500);
    const btn = p.getByRole('button', { name: /new event|add event/i }).first();
    if (await btn.count()) { await btn.click(); await p.waitForTimeout(400);
      for (const row of await measure()) { const k = row.parent + ' >> ' + row.child; if (!pairs.has(k)) pairs.set(k, { ...row, routes: ['dialog'] }); } }
  } catch (e) { console.error('overlay', e.message); }
  fs.writeFileSync('radius.json', JSON.stringify([...pairs.values()], null, 1));
  console.log(pairs.size);
  await b.close();
})().catch((e) => { console.error(e.message); process.exit(1); });

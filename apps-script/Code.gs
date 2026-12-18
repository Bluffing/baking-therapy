/**
 * Baking Therapy order backend - Google Apps Script bound to a Google Sheet.
 *
 * Sheet tabs (created or renamed by setup()):
 *   Produits:  id | nom | mode | formats | saveurs | max_total | disponible
 *   Commandes: recu_le | no_commande | nom | cueillette | articles | total | statut
 *
 * Products tab:
 *   mode "format":   customer picks one format (e.g. "3 biscuits=5; 6 biscuits=10") and one saveur.
 *                    A single format shows as a checkbox. Several choice groups: "Gâteau: Chocolat; Vanille | Glaçage: ..."
 *   mode "quantite": customer picks a quantity per saveur, priced with the first format,
 *                    max_total loaves/items combined.
 *   mode "melange":  customer picks one format, then mixes saveurs to fill it exactly. The box size is
 *                    the number at the start of the format label ("6 biscuits=10" -> 6).
 *
 * Endpoints (after Deploy > New deployment > Web app):
 *   GET  -> { products: [...], pickupDates: ['yyyy-MM-dd', ...] }
 *   POST -> { ok: true, orderId }    places an order (body is JSON sent as text/plain)
 */

// Earliest pickup is this many days from today.
const MIN_LEAD_DAYS = 1;
// Pickup days, 0 = Sunday ... 6 = Saturday. Only the next occurrence of each is offered.
const PICKUP_WEEKDAYS = [5, 1]; // Friday, Monday
// Orders placed on a Sunday get Thursday instead of Monday.
const SUNDAY_PICKUP_WEEKDAYS = [5, 4]; // Friday, Thursday
// Dates with no pickup (yyyy-MM-dd), e.g. ['2026-12-11']. Past dates can stay, they do nothing.
const CLOSED_DATES = ['2026-12-11', '2026-12-21', '2026-12-24', '2026-12-25'];
// Extra pickup dates on other weekdays (yyyy-MM-dd), offered once they are within the next week.
const EXTRA_DATES = ['2026-12-23'];
// Safety cap for "quantite" products without max_total.
const DEFAULT_MAX_QTY = 10;

const PRODUCTS_SHEET = 'Produits';
const ORDERS_SHEET = 'Commandes';
const PRODUCT_HEADERS = ['id', 'nom', 'mode', 'formats', 'saveurs', 'max_total', 'disponible'];
const ORDER_HEADERS = ['recu_le', 'no_commande', 'nom', 'cueillette', 'articles', 'total', 'statut'];

/** Run from the Apps Script editor: creates (or renames the old English) tabs and writes the headers. */
function setup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  [
    [getOrCreateSheet_(ss, PRODUCTS_SHEET, 'Products'), PRODUCT_HEADERS],
    [getOrCreateSheet_(ss, ORDERS_SHEET, 'Orders'), ORDER_HEADERS],
  ].forEach(([sheet, headers]) => {
    sheet.getRange(1, 1, 1, sheet.getMaxColumns()).clearContent();
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.setFrozenRows(1);
  });
}

function getOrCreateSheet_(ss, name, legacyName) {
  const sheet = ss.getSheetByName(name);
  if (sheet) return sheet;
  const legacy = ss.getSheetByName(legacyName);
  return legacy ? legacy.setName(name) : ss.insertSheet(name);
}

function doGet() {
  return json_({ products: readProducts_(), pickupDates: pickupDates_() });
}

function doPost(e) {
  try {
    const body = JSON.parse((e && e.postData && e.postData.contents) || '{}');

    // Honeypot: real users never fill this hidden field, bots usually do.
    if (body.website) return json_({ ok: true, orderId: 'ignored' });

    const order = validate_(body);

    const lock = LockService.getScriptLock();
    lock.waitLock(10000);
    try {
      SpreadsheetApp.getActiveSpreadsheet().getSheetByName(ORDERS_SHEET).appendRow([
        new Date(),
        order.orderId,
        safe_(order.name),
        order.pickupDate,
        safe_(order.itemsText),
        order.total,
        'nouvelle',
      ]);
    } finally {
      lock.releaseLock();
    }

    return json_({ ok: true, orderId: order.orderId });
  } catch (err) {
    return json_({ ok: false, error: String(err.message || err) });
  }
}

/** Next date (>= MIN_LEAD_DAYS away) for each pickup weekday, plus upcoming EXTRA_DATES, sorted. */
function pickupDates_() {
  const tz = Session.getScriptTimeZone();
  // 'u' is 1 (Monday) to 7 (Sunday); % 7 makes Sunday 0.
  const weekdayOf = date => Number(Utilities.formatDate(date, tz, 'u')) % 7;
  const dayString = d => Utilities.formatDate(new Date(Date.now() + d * 86400000), tz, 'yyyy-MM-dd');
  const weekdays = weekdayOf(new Date()) === 0 ? SUNDAY_PICKUP_WEEKDAYS : PICKUP_WEEKDAYS;
  const dates = [];
  weekdays.forEach(weekday => {
    for (let d = MIN_LEAD_DAYS; d < MIN_LEAD_DAYS + 7; d++) {
      const date = new Date(Date.now() + d * 86400000);
      if (weekdayOf(date) === weekday) {
        dates.push(Utilities.formatDate(date, tz, 'yyyy-MM-dd'));
        break;
      }
    }
  });
  const first = dayString(MIN_LEAD_DAYS);
  const last = dayString(MIN_LEAD_DAYS + 6);
  EXTRA_DATES.forEach(date => date >= first && date <= last && dates.indexOf(date) < 0 && dates.push(date));
  return dates.filter(date => CLOSED_DATES.indexOf(date) < 0).sort();
}

function readProducts_() {
  const rows = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(PRODUCTS_SHEET).getDataRange().getValues();
  rows.shift(); // headers
  return rows
    .filter(r => String(r[0]).trim() && isYes_(r[6]))
    .map(r => ({
      id: String(r[0]).trim(),
      name: String(r[1]).trim(),
      mode: parseMode_(r[2]),
      formats: parseFormats_(r[3]),
      flavors: splitList_(r[4]),
      groups: parseGroups_(r[4]),
      maxTotal: Math.floor(Number(r[5])) || DEFAULT_MAX_QTY,
    }))
    .map(p => (p.mode === 'melange' ? Object.assign(p, { formats: p.formats.filter(f => f.size > 0) }) : p))
    .filter(p => p.formats.length);
}

function parseMode_(v) {
  const mode = String(v).trim().toLowerCase();
  if (/^quantit/.test(mode)) return 'quantite';
  if (/^m[eé]lange/.test(mode)) return 'melange';
  return 'format';
}

/** "3 biscuits=5; 6 biscuits=10" -> [{ label: '3 biscuits', price: 5, size: 3 }, ...] */
function parseFormats_(text) {
  return splitList_(text)
    .map(s => {
      const i = s.lastIndexOf('=');
      if (i < 0) return null;
      const label = s.slice(0, i).trim();
      const price = Number(s.slice(i + 1).replace(',', '.').replace('$', '').trim());
      return { label, price, size: parseInt(label, 10) || 0 };
    })
    .filter(f => f && f.label && f.price >= 0);
}

/**
 * "format" option groups: "Gâteau: Chocolat; Vanille | Glaçage: Chocolat; Vanille"
 *   -> [{ label: 'Gâteau', options: ['Chocolat', 'Vanille'] }, { label: 'Glaçage', ... }]
 * Without "|" it is one unlabeled group (the usual list of saveurs).
 */
function parseGroups_(text) {
  const value = String(text == null ? '' : text);
  if (value.indexOf('|') < 0) return [{ label: '', options: splitList_(value) }].filter(g => g.options.length);
  return value.split('|')
    .map(part => {
      const i = part.indexOf(':');
      return i < 0 ? { label: '', options: splitList_(part) } : { label: part.slice(0, i).trim(), options: splitList_(part.slice(i + 1)) };
    })
    .filter(g => g.options.length);
}

/** Valid per-flavor quantities -> { count, text: "2 Blanc, 1 Brun" } */
function countFlavors_(product, quantities) {
  const parts = [];
  let count = 0;
  product.flavors.forEach(flavor => {
    const qty = Math.floor(Number((quantities || {})[flavor]) || 0);
    if (qty > 0) {
      count += qty;
      parts.push(qty + ' ' + flavor);
    }
  });
  return { count, text: parts.join(', ') };
}

function splitList_(text) {
  return String(text == null ? '' : text).split(';').map(s => s.trim()).filter(Boolean);
}

function isYes_(v) {
  return ['true', 'vrai', 'oui', 'yes', '1'].indexOf(String(v).trim().toLowerCase()) >= 0;
}

function validate_(body) {
  const name = str_(body.name, 100);
  const pickupDate = str_(body.pickupDate, 10);

  if (!name) throw new Error('Votre nom est requis.');
  if (pickupDates_().indexOf(pickupDate) < 0) throw new Error('Choisissez une date de cueillette valide.');

  // Prices always come from the sheet, never from the browser.
  const catalog = {};
  readProducts_().forEach(p => (catalog[p.id] = p));

  const seen = {};
  const lines = [];
  let total = 0;
  (Array.isArray(body.items) ? body.items : []).forEach(item => {
    const product = catalog[String(item.id)];
    if (!product || seen[product.id]) return;
    seen[product.id] = true;

    if (product.mode === 'quantite') {
      const { count, text } = countFlavors_(product, item.quantities);
      if (!count) return;
      if (count > product.maxTotal) throw new Error('Maximum ' + product.maxTotal + ' au total pour ' + product.name + '.');
      const price = count * product.formats[0].price;
      lines.push(product.name + ' : ' + text + ' (' + money_(price) + ')');
      total += price;
      return;
    }

    const format = product.formats.find(f => f.label === item.format);
    if (!format) return;

    if (product.mode === 'melange') {
      const { count, text } = countFlavors_(product, item.quantities);
      if (count !== format.size) {
        throw new Error('Choisissez exactement ' + format.size + ' saveurs pour ' + product.name + ' (' + count + ' choisies).');
      }
      lines.push(product.name + ' : ' + format.label + ' - ' + text + ' (' + money_(format.price) + ')');
      total += format.price;
      return;
    }

    // One choice per option group; older pages send a single "flavor".
    const choices = Array.isArray(item.choices) ? item.choices : [item.flavor];
    const parts = product.groups.map((g, k) => {
      const option = g.options.length === 1 ? g.options[0] : g.options.find(o => o === choices[k]);
      if (!option) throw new Error('Choisissez ' + (g.label ? 'une option « ' + g.label + ' »' : 'une saveur') + ' pour ' + product.name + '.');
      return g.label ? g.label + ' : ' + option : option;
    });
    lines.push(product.name + ' : ' + format.label + (parts.length ? ' - ' + parts.join(' / ') : '') + ' (' + money_(format.price) + ')');
    total += format.price;
  });
  if (!lines.length) throw new Error('Votre commande est vide.');

  const tz = Session.getScriptTimeZone();
  return {
    orderId: Utilities.formatDate(new Date(), tz, 'yyMMdd') + '-' + Math.random().toString(36).slice(2, 6).toUpperCase(),
    name, pickupDate,
    itemsText: lines.join('\n'),
    total: Math.round(total * 100) / 100,
  };
}

function money_(n) {
  return n.toFixed(2).replace('.', ',') + ' $';
}

function str_(v, max) {
  return String(v == null ? '' : v).trim().slice(0, max);
}

// Stops customer input from being interpreted as a spreadsheet formula.
function safe_(v) {
  return /^[=+\-@]/.test(v) ? "'" + v : v;
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

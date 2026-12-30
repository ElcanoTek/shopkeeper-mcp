// Pure, deterministic business math. No network, no file access, no clock, no randomness.
//
// Each tool is { name, title, description, inputSchema, run }. The JSON Schema is the single
// source of truth: callTool() enforces it and fills in its defaults before run() sees anything.
// Error messages never repeat caller-supplied text, so hostile input cannot ride back to a model.

/** Input the caller can fix. The server reports these as `isError` tool results. */
export class ToolInputError extends Error {
  name = 'ToolInputError';
}

// ---------------------------------------------------------------- rounding

// Binary floats turn 1.005 * 100 into 100.49999999999999. Trimming to 15 significant digits
// removes that noise, so halves round the way they do on paper.
const denoise = (x) => Number(x.toPrecision(15));

/** Round half away from zero to `places` decimals (never returns -0). */
export function round(x, places = 2) {
  const f = 10 ** places;
  return (Math.sign(x) * Math.round(denoise(Math.abs(x) * f))) / f || 0;
}
const ceil = (x, places = 2) => Math.ceil(denoise(x * 10 ** places)) / 10 ** places;
const floor = (x, places = 2) => Math.floor(denoise(x * 10 ** places)) / 10 ** places;
const usd = (x) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

// ---------------------------------------------------------------- validation

const TYPE_CHECKS = {
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isSafeInteger(v),
  string: (v) => typeof v === 'string',
  boolean: (v) => typeof v === 'boolean',
};
const TYPE_NAMES = {
  number: 'a finite number',
  integer: 'a whole number',
  string: 'a string',
  boolean: 'true or false',
};

/** Check `args` against a flat object schema and return a clean copy with defaults applied. */
export function validate(schema, args) {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw new ToolInputError('Arguments must be a JSON object.');
  }
  const allowed = Object.keys(schema.properties);
  if (Object.keys(args).some((key) => !Object.hasOwn(schema.properties, key))) {
    throw new ToolInputError(`Unknown argument. Allowed arguments: ${allowed.join(', ')}.`);
  }
  const clean = {};
  for (const key of allowed) {
    const rule = schema.properties[key];
    if (!Object.hasOwn(args, key)) {
      if (schema.required?.includes(key)) throw new ToolInputError(`Missing required argument: ${key}.`);
      if ('default' in rule) clean[key] = rule.default;
      continue;
    }
    const value = args[key];
    if (!TYPE_CHECKS[rule.type](value)) {
      throw new ToolInputError(`${key} must be ${TYPE_NAMES[rule.type]}.`);
    }
    if (rule.enum && !rule.enum.includes(value)) {
      throw new ToolInputError(`${key} must be one of: ${rule.enum.join(', ')}.`);
    }
    if (rule.minimum !== undefined && value < rule.minimum) {
      throw new ToolInputError(`${key} must be at least ${rule.minimum}.`);
    }
    if (rule.maximum !== undefined && value > rule.maximum) {
      throw new ToolInputError(`${key} must be at most ${rule.maximum}.`);
    }
    if (rule.minLength !== undefined && value.length < rule.minLength) {
      throw new ToolInputError(`${key} must not be empty.`);
    }
    if (rule.maxLength !== undefined && value.length > rule.maxLength) {
      throw new ToolInputError(`${key} must be at most ${rule.maxLength} characters.`);
    }
    clean[key] = value;
  }
  return clean;
}

const objectSchema = (properties, required) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
});
const MAX_MONEY = 1_000_000;
const money = (description, extra = {}) => ({
  type: 'number',
  minimum: 0,
  maximum: MAX_MONEY,
  description,
  ...extra,
});
const percent = (description, extra = {}) => ({
  type: 'number',
  minimum: 0,
  maximum: 100,
  description: `${description} Written as a percent: 5 means 5%.`,
  ...extra,
});

// ---------------------------------------------------------------- unit_economics

// Published US rates, checked December 2026. Each component is rounded to the cent on its own.
export const FEE_PRESETS = {
  stripe_us: {
    parts: [{ name: 'Card processing', pct: 2.9, fixed: 0.3 }],
    note: 'Stripe US standard online card rate. International cards and currency conversion cost more.',
  },
  polar: {
    parts: [{ name: 'Merchant of record fee', pct: 4, fixed: 0.4 }],
    note: 'Polar early-member rate, only for accounts created before 27 May 2026. Newer accounts on the free plan pay 5% + $0.50: use feePreset "custom" with customFeePct 5 and customFeeFixed 0.5.',
  },
  shopify_basic: {
    parts: [{ name: 'Card processing', pct: 2.9, fixed: 0.3 }],
    note: 'Shopify Basic, US online cards through Shopify Payments. The monthly plan is not included.',
  },
  etsy: {
    parts: [
      { name: 'Transaction fee', pct: 6.5, fixed: 0 },
      { name: 'Payment processing', pct: 3, fixed: 0.25 },
      { name: 'Listing fee', pct: 0, fixed: 0.2 },
    ],
    note: 'Etsy US rates. Offsite Ads and regulatory fees are not included.',
  },
};

const feeParts = (parts, price) =>
  parts.map((p) => ({ name: p.name, amount: round((price * p.pct) / 100 + p.fixed) }));
const total = (parts) => round(parts.reduce((sum, p) => sum + p.amount, 0));

/** A price that really clears the target margin after per-component cent rounding. */
function priceForMargin(landed, parts, targetPct) {
  const pct = parts.reduce((sum, p) => sum + p.pct, 0);
  const fixed = parts.reduce((sum, p) => sum + p.fixed, 0);
  const kept = denoise(1 - pct / 100 - targetPct / 100);
  if (kept < 0.005) return null; // fees plus margin would eat (almost) the whole price
  let price = Math.max(0.01, ceil((landed + fixed) / kept));
  // Rounded fees can cost a cent or so more than the exact formula. Step up until it holds.
  // Each cent adds at least 0.005 cents of slack against at most 1.5 cents of rounding.
  while (denoise(price - landed - total(feeParts(parts, price))) < denoise((price * targetPct) / 100)) {
    price = round(price + 0.01);
  }
  return price;
}

function unitEconomics(a) {
  const custom = a.feePreset === 'custom';
  const hasPct = a.customFeePct !== undefined;
  const hasFixed = a.customFeeFixed !== undefined;
  if (custom && !(hasPct && hasFixed)) {
    throw new ToolInputError('feePreset "custom" needs both customFeePct and customFeeFixed.');
  }
  if (!custom && (hasPct || hasFixed)) {
    throw new ToolInputError('customFeePct and customFeeFixed only work with feePreset "custom".');
  }
  const { parts, note } = custom
    ? {
        parts: [{ name: 'Custom fee', pct: a.customFeePct, fixed: a.customFeeFixed }],
        note: 'Custom fee supplied by the caller.',
      }
    : FEE_PRESETS[a.feePreset];

  const price = round(a.price);
  const direct = a.productionCost + a.packagingCost + a.shippingCost;
  const landedCost = round(direct * (1 + a.returnsAllowancePct / 100));
  const breakdown = feeParts(parts, price);
  const fee = total(breakdown);
  const grossProfit = round(price - landedCost - fee);
  const grossMarginPct = round((grossProfit / price) * 100);
  const minimumPrice = priceForMargin(landedCost, parts, a.targetGrossMarginPct);
  const breakEvenPrice = priceForMargin(landedCost, parts, 0);

  const warnings = [];
  if (grossProfit < 0) warnings.push('Every sale loses money at this price.');
  if (minimumPrice === null) {
    warnings.push('No price can reach this target margin, because fees and margin together use up the whole price. Lower the target.');
  }
  const meetsTarget = denoise(grossProfit) >= denoise((price * a.targetGrossMarginPct) / 100);
  return {
    summary:
      `At ${usd(price)}, each sale costs ${usd(landedCost)} landed plus ${usd(fee)} in fees, leaving ` +
      `${usd(grossProfit)} gross profit (${grossMarginPct}% margin). ` +
      (minimumPrice === null
        ? `A ${a.targetGrossMarginPct}% margin is not reachable at any price.`
        : `For a ${a.targetGrossMarginPct}% margin, charge at least ${usd(minimumPrice)}.`),
    price,
    landedUnitCost: landedCost,
    returnsAllowance: round(landedCost - round(direct)),
    paymentFee: fee,
    paymentFeeBreakdown: breakdown,
    grossProfit,
    grossMarginPct,
    targetGrossMarginPct: a.targetGrossMarginPct,
    meetsTarget,
    minimumPriceForTargetMargin: minimumPrice,
    breakEvenPrice,
    warnings,
    assumptions: [
      note,
      'Returns allowance is a percent of production + packaging + shipping.',
      'Sales tax, ad spend, subscriptions and your own time are not included.',
    ],
  };
}

// ---------------------------------------------------------------- ad_test_budget

function adTestBudget(a) {
  const orderValue = round(a.orderValue);
  const profit = round(a.grossProfitPerOrder);
  if (profit > orderValue) {
    throw new ToolInputError('grossProfitPerOrder cannot be more than orderValue.');
  }
  const base = a.baseConversionPct;
  const conservative = a.conservativeConversionPct ?? denoise(base / 2);
  const upside = a.upsideConversionPct ?? Math.min(100, denoise(base * 1.5));
  if (!(conservative <= base && base <= upside)) {
    throw new ToolInputError('Conversion rates must run conservative <= base <= upside.');
  }

  const clicks = Math.floor(denoise(a.testBudget / a.costPerClick));
  const scenario = (name, ratePct) => {
    const rate = ratePct / 100;
    const orders = clicks * rate;
    return {
      name,
      conversionPct: ratePct,
      estimatedClicks: clicks,
      estimatedOrders: round(orders),
      costPerOrder: round(a.costPerClick / rate),
      roas: round((orderValue * rate) / a.costPerClick),
      profitAfterAds: round(orders * profit - a.testBudget),
      // Judged per click, so a leftover fraction of a click cannot flip the answer.
      breaksEven: denoise(profit * rate) >= denoise(a.costPerClick),
    };
  };
  const scenarios = [
    scenario('conservative', conservative),
    scenario('base', base),
    scenario('upside', upside),
  ];
  const [low, mid, high] = scenarios.map((s) => s.breaksEven);
  const verdict = low ? 'promising' : mid ? 'marginal' : high ? 'risky' : 'not_viable';

  const breakEvenCac = profit > 0 ? profit : null;
  // Rounded up: a ROAS rounded down would look like break-even while losing money.
  const breakEvenRoas = profit > 0 ? ceil(orderValue / profit) : null;
  const breakEvenConversionPct = profit > 0 ? ceil((a.costPerClick / profit) * 100) : null;

  const spend = verdict !== 'not_viable';
  const recommendedDailyCap = spend ? floor(a.testBudget / a.testDays) : 0;
  const stopLoss = spend ? round(Math.min(a.testBudget, 3 * profit)) : 0;

  const warnings = [];
  if (profit <= 0) {
    warnings.push('There is no gross profit to pay for ads, so every ad sale loses more money. Fix the price or costs before you advertise.');
  } else if (verdict === 'not_viable') {
    warnings.push(`Your margin is too small for paid ads at this click price. You would need ${breakEvenConversionPct}% of clicks to buy, which is above even your upside guess. Raise the price, cut costs, or use free channels first.`);
  } else if (verdict === 'risky') {
    warnings.push('Your margin is thin for paid ads. This only pays off if your upside conversion rate comes true.');
  } else if (verdict === 'marginal') {
    warnings.push('This works at your base rate but loses money at the conservative rate. Treat the budget as the price of finding out.');
  }
  if (spend && clicks * (base / 100) < 3) {
    warnings.push('This budget should bring fewer than 3 orders at the base rate, which is too few to judge the ads fairly.');
  }

  return {
    summary: spend
      ? `Break-even is ${usd(breakEvenCac)} per customer, or ${breakEvenRoas}x ROAS. ${usd(a.testBudget)} buys about ${clicks} clicks and ${scenarios[1].estimatedOrders} orders at the base rate. ` +
        `Cap spend at ${usd(recommendedDailyCap)} a day and stop if you reach ${usd(stopLoss)} with no orders. Verdict: ${verdict}.`
      : `Do not run this ad test yet. ${warnings[0]}`,
    verdict,
    breakEvenCac,
    breakEvenRoas,
    breakEvenConversionPct,
    scenarios,
    testDays: a.testDays,
    recommendedDailyCap,
    stopLossThreshold: stopLoss,
    warnings,
    assumptions: [
      'Break-even counts the first order only, not repeat purchases.',
      'The stop-loss is 3x break-even CAC, limited to the budget. If ads were truly breaking even, spending that much with no orders would happen only about 5% of the time.',
      'Conversion rates and click price are your estimates, not predictions.',
    ],
  };
}

// ---------------------------------------------------------------- book_cover_dimensions

// Inches of spine per page (one side of a leaf). ESTIMATES: verify with the printer's template.
export const PAPER_CALIPERS = {
  white_60lb: 0.002252, // KDP black-and-white, white paper
  cream_60lb: 0.0025, // KDP black-and-white, cream paper
  coated_80lb: 0.002252, // about 444 pages per inch, the figure Lulu publishes
};

const BLEED = 0.125;
// Typical print-on-demand case laminate, based on KDP's 15 mm wrap and 10 mm hinge. The board
// and spine allowances are widely reported rather than officially published.
const HARDCOVER = {
  wrap: 0.591,
  boardExtraWidth: 0.197, // per cover, beyond trim
  boardExtraHeight: 0.236, // in total, beyond trim
  spineExtra: 0.189, // boards
  hinge: 0.394,
};
const PAGE_RANGE = { paperback: [24, 828], hardcover: [75, 550] };

const both = (inches) => ({ inches: round(inches, 4), mm: round(inches * 25.4) });

function bookCoverDimensions(a) {
  const hard = a.binding === 'hardcover';
  const pages = a.pageCount + (a.pageCount % 2);
  const spine = pages * PAPER_CALIPERS[a.paperStock] + (hard ? HARDCOVER.spineExtra : 0);
  const edge = hard ? HARDCOVER.wrap : BLEED;
  const panelWidth = a.trimWidthIn + (hard ? HARDCOVER.boardExtraWidth : 0);
  const panelHeight = a.trimHeightIn + (hard ? HARDCOVER.boardExtraHeight : 0);
  const width = both(2 * edge + 2 * panelWidth + spine);
  const height = both(2 * edge + panelHeight);

  const warnings = ['These are estimates. Download the printer’s own template for this exact book and match it before you order.'];
  if (hard) {
    warnings.push('Hardcover sizes vary most between printers. The board, wrap and spine allowances here are typical print-on-demand values.');
  }
  if (pages !== a.pageCount) {
    warnings.push(`Page count was rounded up to ${pages}, because every sheet has two sides.`);
  }
  const [min, max] = PAGE_RANGE[a.binding];
  if (pages < min || pages > max) {
    warnings.push(`Print-on-demand ${a.binding} books usually need ${min} to ${max} pages.`);
  }
  if (pages < 80) warnings.push('Leave the spine blank: books under 80 pages are usually too thin for spine text.');

  return {
    summary:
      `Full ${a.binding} cover: ${width.inches} x ${height.inches} in (${width.mm} x ${height.mm} mm), ` +
      `with a ${round(spine, 4)} in spine for ${pages} pages. Check it against the printer’s own template.`,
    fullCoverWidth: width,
    fullCoverHeight: height,
    spineWidth: both(spine),
    bleed: both(BLEED),
    // How far artwork runs past the finished edge: bleed on a paperback, turn-in on a hardcover.
    artworkBeyondEdge: both(edge),
    safeMargin: both(0.25),
    spineTextMargin: both(0.0625),
    hinge: hard ? both(HARDCOVER.hinge) : null,
    spineStartsAt: both(edge + panelWidth),
    frontCoverStartsAt: both(edge + panelWidth + spine),
    pagesUsed: pages,
    caliperInchesPerPage: PAPER_CALIPERS[a.paperStock],
    spineTextRecommended: pages >= 80,
    isEstimate: true,
    warnings,
    assumptions: [
      hard
        ? 'Width = 2 x wrap + 2 x (trim width + 0.197 in board) + spine. Height = 2 x wrap + trim height + 0.236 in board. Spine = pages x caliper + 0.189 in. The 0.591 in wrap replaces the 0.125 in bleed.'
        : 'Width = 2 x bleed + 2 x trim width + spine. Height = 2 x bleed + trim height. Spine = pages x caliper. Some printers, such as Lulu, add about 0.06 in to the spine for the cover stock.',
      'Keep text and logos at least the safe margin inside the finished edge, and out of the hinge on a hardcover.',
      'Positions are measured from the left edge of the flat file, with the back cover on the left (left-to-right books).',
    ],
  };
}

// ---------------------------------------------------------------- build_utm_url

const UTM_FIELDS = ['source', 'medium', 'campaign', 'term', 'content'];
const MAX_URL = 2048;

function checkBaseUrl(raw) {
  // Checked on the raw text, because the URL parser quietly strips or repairs all of these.
  if (/[\s\p{C}\\]/u.test(raw)) {
    throw new ToolInputError('baseUrl must not contain spaces, control characters or backslashes.');
  }
  if (!/^https:\/\/[^/]/i.test(raw)) {
    throw new ToolInputError('baseUrl must be a full link starting with https://.');
  }
  if (raw.slice(8).split(/[/?#]/, 1)[0].includes('@')) {
    throw new ToolInputError('baseUrl must not contain a username or password.');
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolInputError('baseUrl is not a valid link.');
  }
  // Public host names have a dot and do not end in a number (which would be an IP address).
  if (!/^(?:[a-z0-9_-]+\.)+(?!\d+$)[a-z0-9-]+$/.test(url.hostname) || url.hostname.endsWith('.localhost')) {
    throw new ToolInputError('baseUrl must use a public domain name, not an IP address or a local name.');
  }
  return url;
}

function cleanUtmValue(field, raw) {
  if (/\p{C}/u.test(raw)) throw new ToolInputError(`${field} must not contain control or invisible characters.`);
  const value = raw.normalize('NFC').trim().toLowerCase().replace(/\s+/gu, '-');
  if (!value) throw new ToolInputError(`${field} must not be empty.`);
  if (!/^[\p{L}\p{M}\p{N}._~-]+$/u.test(value)) {
    throw new ToolInputError(`${field} may only use letters, numbers, spaces, dots, dashes, underscores and tildes.`);
  }
  return value;
}

const queryKey = (pair) => {
  const key = pair.split('=', 1)[0];
  try {
    return decodeURIComponent(key).toLowerCase();
  } catch {
    return key.toLowerCase();
  }
};

function buildUtmUrl(a) {
  const url = checkBaseUrl(a.baseUrl);
  const parameters = {};
  for (const field of UTM_FIELDS) {
    if (a[field] !== undefined) parameters[`utm_${field}`] = cleanUtmValue(field, a[field]);
  }

  // Old standard UTM tags are dropped. Everything else in the query stays byte for byte.
  const standard = new Set(UTM_FIELDS.map((f) => `utm_${f}`));
  const pairs = url.search.slice(1).split('&').filter(Boolean);
  const kept = pairs.filter((pair) => !standard.has(queryKey(pair)));
  const replaced = [...new Set(pairs.map(queryKey).filter((key) => standard.has(key)))];
  const added = Object.entries(parameters).map(([key, value]) => `${key}=${encodeURIComponent(value)}`);
  url.search = [...kept, ...added].join('&');
  if (url.href.length > MAX_URL) {
    throw new ToolInputError(`The finished link would be longer than ${MAX_URL} characters.`);
  }

  const warnings = [];
  if (replaced.length) warnings.push(`Replaced UTM tags already on the link: ${replaced.join(', ')}.`);
  if (url.hostname.split('.').some((label) => label.startsWith('xn--'))) {
    warnings.push('The domain uses non-English characters, shown here in its encoded form. Check it is the site you mean.');
  }
  return { summary: `Tracking link: ${url.href}`, url: url.href, parameters, warnings };
}

// ---------------------------------------------------------------- prelaunch_audit

// In the order to fix them: money first, then product, checkout, legal, and spend last.
const CHECKS = [
  ['priceCoversLandedCost', 'The price covers landed cost and fees.', 'Run unit_economics with real quotes and set a price that leaves a profit.'],
  ['sampleInspected', 'A real sample was inspected.', 'Order one finished sample, check it in person, and fix any defects.'],
  ['testedCheckout', 'Checkout was tested from start to finish.', 'Place one real order yourself, confirm the receipt and payout, then refund it.'],
  ['salesTaxChecked', 'Sales tax duties were checked.', 'Find out where you must collect sales tax or VAT and set it up. Ask an accountant if unsure.'],
  ['refundPolicyReady', 'A refund policy is published.', 'Write a short refund policy and link it from the product page and checkout.'],
  ['humanApprovalForSpend', 'A person approved the spending.', 'Ask the owner to approve a specific budget in writing before any money is spent.'],
];

function prelaunchAudit(a) {
  const blockers = CHECKS.filter(([key]) => !a[key]).map(([check, , fix]) => ({ check, fix }));
  const passed = CHECKS.length - blockers.length;
  const readinessScore = Math.round((passed / CHECKS.length) * 100);
  const ready = blockers.length === 0;
  const nextAction = ready
    ? 'Launch to a small group first, and watch the first few orders closely.'
    : blockers[0].fix;
  return {
    summary: `${ready ? 'Ready to launch' : 'Not ready to launch'}: ${passed} of ${CHECKS.length} checks passed (${readinessScore}/100). Next: ${nextAction}`,
    ready,
    readinessScore,
    checksPassed: passed,
    checksTotal: CHECKS.length,
    blockers,
    nextAction,
    assumptions: ['This relies on the answers given. It does not verify them, and it is not legal or tax advice.'],
  };
}

// ---------------------------------------------------------------- registry

export const TOOLS = [
  {
    name: 'unit_economics',
    title: 'Unit economics',
    description:
      'Work out landed unit cost, payment or platform fees, gross profit, gross margin and the minimum price for a target margin. Amounts are US dollars per unit. Use this instead of estimating margins.',
    inputSchema: objectSchema(
      {
        price: money('What the customer pays per unit, including any shipping you charge, before sales tax.', { minimum: 0.01 }),
        productionCost: money('Cost to make or buy one unit.'),
        packagingCost: money('Packaging cost per unit.', { default: 0 }),
        shippingCost: money('Shipping cost you pay per unit.', { default: 0 }),
        returnsAllowancePct: percent('Allowance for returns and damage, as a share of production + packaging + shipping.', { default: 0 }),
        feePreset: {
          type: 'string',
          enum: [...Object.keys(FEE_PRESETS), 'custom'],
          default: 'stripe_us',
          description:
            'stripe_us 2.9% + $0.30; polar 4% + $0.40 (early-member rate, newer accounts should use custom); shopify_basic 2.9% + $0.30; etsy 6.5% + 3% + $0.25 + $0.20 listing; or custom.',
        },
        customFeePct: percent('Percentage fee. Only with feePreset "custom".'),
        customFeeFixed: money('Fixed fee per order in dollars. Only with feePreset "custom".'),
        targetGrossMarginPct: percent('Gross margin to aim for.', { maximum: 99, default: 60 }),
      },
      ['price', 'productionCost'],
    ),
    run: unitEconomics,
  },
  {
    name: 'ad_test_budget',
    title: 'Ad test budget',
    description:
      'Work out break-even CAC and ROAS, likely clicks and orders at three conversion rates, a daily cap and a stop-loss for a small paid ad test. Warns when the margin is too small for ads. It never spends money. Get grossProfitPerOrder from unit_economics.',
    inputSchema: objectSchema(
      {
        orderValue: money('Average revenue per order in dollars.', { minimum: 0.01 }),
        grossProfitPerOrder: money('Gross profit per order after landed cost and fees, before ads. Can be negative.', { minimum: -MAX_MONEY }),
        testBudget: money('Total dollars you can afford to lose on the test.', { minimum: 1 }),
        costPerClick: money('Expected cost per click in dollars.', { minimum: 0.01, maximum: 10_000 }),
        baseConversionPct: percent('Realistic share of clicks that buy.', { minimum: 0.01, default: 2 }),
        conservativeConversionPct: percent('Pessimistic share of clicks that buy. Defaults to half the base rate.', { minimum: 0.001 }),
        upsideConversionPct: percent('Optimistic share of clicks that buy. Defaults to 1.5x the base rate.', { minimum: 0.01 }),
        testDays: { type: 'integer', minimum: 1, maximum: 365, default: 7, description: 'How many days to spread the budget over.' },
      },
      ['orderValue', 'grossProfitPerOrder', 'testBudget', 'costPerClick'],
    ),
    run: adTestBudget,
  },
  {
    name: 'book_cover_dimensions',
    title: 'Book cover dimensions',
    description:
      'Estimate full-wrap print cover width and height, spine width, bleed and safe margins, in inches and mm. Paper thickness is a standard print-on-demand estimate: always verify against the printer’s own template.',
    inputSchema: objectSchema(
      {
        trimWidthIn: { type: 'number', minimum: 3, maximum: 14, description: 'Finished page width in inches, such as 6.' },
        trimHeightIn: { type: 'number', minimum: 3, maximum: 20, description: 'Finished page height in inches, such as 9.' },
        pageCount: { type: 'integer', minimum: 2, maximum: 2000, description: 'Interior pages, counting both sides of each sheet.' },
        binding: { type: 'string', enum: ['paperback', 'hardcover'], default: 'paperback', description: 'Hardcover means printed case laminate, not a dust jacket.' },
        paperStock: {
          type: 'string',
          enum: Object.keys(PAPER_CALIPERS),
          default: 'white_60lb',
          description: 'Interior paper. Estimated inches per page: white_60lb 0.002252, cream_60lb 0.0025, coated_80lb 0.002252.',
        },
      },
      ['trimWidthIn', 'trimHeightIn', 'pageCount'],
    ),
    run: bookCoverDimensions,
  },
  {
    name: 'build_utm_url',
    title: 'Build UTM link',
    description:
      'Build a clean https:// campaign tracking link. Lowercases tags, turns spaces into dashes, and replaces UTM tags already on the link. It does not open the link.',
    inputSchema: objectSchema(
      {
        baseUrl: { type: 'string', minLength: 1, maxLength: MAX_URL, description: 'Landing page link, starting with https://.' },
        source: { type: 'string', minLength: 1, maxLength: 100, description: 'Where the traffic comes from, such as newsletter or instagram.' },
        medium: { type: 'string', minLength: 1, maxLength: 100, description: 'Type of channel, such as email, cpc or social.' },
        campaign: { type: 'string', minLength: 1, maxLength: 100, description: 'Campaign name, such as spring-launch.' },
        term: { type: 'string', minLength: 1, maxLength: 100, description: 'Optional paid search keyword.' },
        content: { type: 'string', minLength: 1, maxLength: 100, description: 'Optional label to tell ads or links apart.' },
      },
      ['baseUrl', 'source', 'medium', 'campaign'],
    ),
    run: buildUtmUrl,
  },
  {
    name: 'prelaunch_audit',
    title: 'Pre-launch audit',
    description:
      'Score launch readiness from six yes/no answers, list the blockers and give the next action. Ask the user for each answer. Never assume true.',
    inputSchema: objectSchema(
      Object.fromEntries(CHECKS.map(([key, description]) => [key, { type: 'boolean', description }])),
      CHECKS.map(([key]) => key),
    ),
    run: prelaunchAudit,
  },
];

const TOOLS_BY_NAME = new Map(TOOLS.map((tool) => [tool.name, tool]));
export const hasTool = (name) => TOOLS_BY_NAME.has(name);

/** Validate `args` and run a tool. Throws ToolInputError when the caller can fix the input. */
export function callTool(name, args = {}) {
  const tool = TOOLS_BY_NAME.get(name);
  if (!tool) throw new ToolInputError('Unknown tool.');
  return tool.run(validate(tool.inputSchema, args));
}

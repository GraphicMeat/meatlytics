// Included in the closure of gm.js only on sites with connected payments.
// Never delay navigation or claim a reference field already used by the shop.
function linkPayments(refs) {
  const { stripe, paddle, lemonsqueezy } = refs;
  const selector = 'a[href],stripe-buy-button,stripe-pricing-table,.paddle_button[data-items]';

  function checkoutURL(value, allowStripe) {
    if (typeof value !== 'string') return value;
    const url = new URL(value, D.baseURI);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return value;
    let key, token;
    if (allowStripe && stripe && url.hostname === 'buy.stripe.com' && url.pathname.length > 1) {
      key = 'client_reference_id';
      token = stripe;
    } else if (lemonsqueezy && url.hostname.endsWith('.lemonsqueezy.com') &&
               /^\/checkout\/buy\/[^/]+\/?$/.test(url.pathname)) {
      key = 'checkout[custom][meatlytics_id]';
      token = lemonsqueezy;
    }
    if (!token || url.searchParams.has(key)) return value;
    // Keep the original encoding of coupon, affiliate and other parameters.
    url.search += (url.search ? '&' : '?') + encodeURIComponent(key) + '=' + token;
    return url.href;
  }

  function custom(data = {}) {
    if (data && typeof data === 'object' && !Array.isArray(data) && !('meatlytics_id' in data))
      return { ...data, meatlytics_id: paddle };
  }

  function decorate(el) {
    try {
      if (paddle && el.matches('.paddle_button[data-items]')) {
        if (el.hasAttribute('data-transaction-id')) return;
        const raw = el.getAttribute('data-custom-data');
        const merged = custom(raw === null ? {} : JSON.parse(raw));
        if (merged) el.setAttribute('data-custom-data', JSON.stringify(merged));
      } else if (el.matches('a[href]')) {
        const url = checkoutURL(el.href, true);
        if (url !== el.href) el.href = url;
      } else if (stripe && el.matches('stripe-buy-button,stripe-pricing-table') &&
                 !el.hasAttribute('client-reference-id')) {
        el.setAttribute('client-reference-id', stripe);
      }
    } catch {}
  }

  // Global SDKs may load after the tracker. Preserve this, all arguments,
  // return values and provider errors. Only change checkout creation.
  const wrapped = new WeakSet();
  function hook(api, key, transform) {
    try {
      const original = api && api[key];
      if (typeof original !== 'function' || wrapped.has(original)) return;
      function open(...args) {
        try { if (args.length) args[0] = transform(args[0]); } catch {}
        return original.apply(this, args);
      }
      wrapped.add(open);
      api[key] = open;
    } catch {}
  }

  function connect() {
    try {
      if (paddle && W.Paddle) hook(W.Paddle.Checkout, 'open', options => {
        if (options && options.items && !options.transactionId) {
          const merged = custom(options.customData);
          if (merged) return { ...options, customData: merged };
        }
        return options;
      });
      if (lemonsqueezy && W.LemonSqueezy) hook(W.LemonSqueezy.Url, 'Open', checkoutURL);
    } catch {}
  }

  function scan(root) {
    try {
      if (root.matches && root.matches(selector)) decorate(root);
      if (root.querySelectorAll) root.querySelectorAll(selector).forEach(decorate);
    } catch {}
  }
  connect();
  scan(D);
  D.addEventListener('load', event => { if (event.target.tagName === 'SCRIPT') connect(); }, true);
  D.addEventListener('click', event => {
    try {
      connect();
      const el = event.target.closest(selector);
      if (el) decorate(el);
    } catch {}
  }, true);
  new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') decorate(record.target);
      else record.addedNodes.forEach(scan);
    }
  }).observe(D, { subtree: true, childList: true, attributeFilter: ['href', 'data-items'] });
}

(() => {
  "use strict";

  // Add the public Ko-fi page URL after its PayPal payout connection is verified.
  // Example: "https://ko-fi.com/subflow"
  // Keep this empty until the page is live so users never see a broken payment link.
  globalThis.SubflowSupport = Object.freeze({
    provider: "Ko-fi",
    label: "Buy me a coffee",
    url: ""
  });
})();

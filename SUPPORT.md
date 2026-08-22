# Configure “Buy me a coffee” support

Subflow is prepared to use **Ko-fi with PayPal** for international support. The public support button remains hidden until a verified Ko-fi URL is configured, preventing a broken or misleading payment link from shipping to users.

## Why Ko-fi instead of Buy Me a Coffee?

As of August 2026, Buy Me a Coffee's published payout-country list does not include South Africa. Ko-fi can pay one-time tips directly to a connected PayPal account. Ko-fi's free plan has no monthly charge and advertises 0% platform fees on one-time tips; PayPal and South African withdrawal/currency-conversion fees still apply.

No legitimate international card or PayPal processor is completely fee-free. “Free” here means **no setup fee and no monthly platform subscription**.

## South African setup

1. Create or verify a South African PayPal account at `https://www.paypal.com/za/`.
2. Link PayPal to FNB's PayPal service. FNB states that this service can withdraw to an FNB account or another linked South African bank account. South African exchange-control requirements apply.
3. Create a free creator page at `https://ko-fi.com/`.
4. Pick a short public page name, ideally `subflow` or a close product-name variation.
5. In Ko-fi payment settings, connect the verified PayPal account.
6. Keep the account on the free one-time-tip setup. Review Ko-fi's current fee settings before publishing; optional contributor, membership, shop, or commission features can have different fees.
7. Make one small test payment from a different account and verify that it reaches PayPal.
8. Copy the final public URL, for example:

   ```text
   https://ko-fi.com/subflow
   ```

9. Open [`shared/support.js`](shared/support.js) and set:

   ```js
   url: "https://ko-fi.com/your-public-name"
   ```

10. Run `npm run check` and `npm run package`. Once the URL is valid, **Buy me a coffee** automatically appears in the toolbar popup and full dashboard.

## Safety rules

- Only place the public Ko-fi page URL in the repository.
- Never commit PayPal credentials, bank details, API keys, recovery codes, identity documents, or Ko-fi login details.
- Do not request payment inside the subscription-transfer flow or block features behind a tip.
- Keep support optional and open it in a normal browser tab.
- State clearly that tips fund maintenance and do not buy priority treatment or guaranteed YouTube compatibility.

## Optional South African fallback

If PayPal withdrawals are inconvenient, create a **Paystack Payment Page** after completing Paystack's South African merchant verification. Paystack has no setup or monthly fee, supports international cards, and charges per successful transaction. A Paystack public payment-page URL can be added later as a second support option; never place Paystack secret keys in the extension.

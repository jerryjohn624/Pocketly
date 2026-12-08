# ⚡ Pocketly — Power Your Life With One Wallet

Pocketly is a lightweight, responsive client-side digital e-wallet web application built with vanilla HTML, CSS, and JavaScript. It simulates core fintech workflows—including peer-to-peer transfers, QR payment requests, cash-in/cash-out channels, PIN security lockouts, transaction reversals, and monthly financial insights—with zero build tools or backend dependencies required.

\---

## ✨ Key Features

* **Account \& Security**

  * User registration and login with `SHA-256` credential hashing (via Web Crypto API with fallback).
  * 4-to-6-digit Transaction PIN verification with a **30-second security lockout** after 3 failed attempts.
  * One-click balance masking (`₱ ••••••`) and virtual card number privacy toggle.
  * Simulated account verification that upgrades daily and per-transaction limits.
* **Peer-to-Peer Transfers \& QR Payments**

  * Send PHP (`₱`) instantly by `@handle`, email, Wallet ID (`PKT...`), or to external recipients.
  * **Dynamic QR Code Generator** (`qrcode-generator`) that encodes shareable deep-links (`#/send?to=...\&amount=...`), downloadable as a PNG image.
  * Quick-pay scanner/link parser modal and "Send Again" strip with favorite recipient pinning.
* **Cash In, Cash Out \& Reversals**

  * Top up via Linked Bank Account (free), Debit/Credit Card (2% fee), or Over-the-Counter partner (`₱10.00` fee).
  * Withdraw via Bank (`₱15.00` fee, enters `Pending` state before auto-settling) or Over-the-Counter (`₱25.00` fee).
  * **Pending Cash-Out Reversal:** Cancel pending bank withdrawals to automatically post a ledger reversal entry and refund the balance.
* **Insights, Receipts \& Export**

  * Real-time **Daily Limit Meter** and **Monthly Insights** inflow/outflow comparison bars.
  * Searchable, filterable transaction ledger (by keyword, date, type, and status).
  * Printable/PDF-ready official digital receipts and one-click **CSV history export**.
* **Responsive \& Accessible UI**

  * Mobile-first bottom tab bar that adapts to a top navigation layout on desktop viewports.
  * Automatic light and dark theme support (`prefers-color-scheme`), keyboard focus indicators, and ARIA live regions.

\---

## 🚀 Getting Started

### Prerequisites

No Node.js, bundlers, or package managers are needed. Any modern web browser and a local static file server will run Pocketly.



### Project Structure

```text
pocketly/
├── index.html               # App shell, SVG brand icons, and modal/toast containers
├── styles.css               # Design tokens, dark mode, card UI, and print receipt styles
├── index.js                 # Data layer, business logic, views, and hash router
└── Visa-Logo-PNG-Image.png  # Virtual card network logo asset
```

> \*\*Note:\*\* Ensure the `<script src="index.js"></script>` tag is included at the bottom of `index.html` right after `qrcode.min.js`, and ensure there is no trailing space in `href="styles.css"`.



### Running Locally

1. Clone or download the repository:

```bash
   git clone https://github.com/your-username/pocketly.git
   cd pocketly
   ```

2. Open `index.html` using a local development server (such as VS Code **Live Server**, `npx serve`, or Python):

```bash
   python -m http.server 8080
   ```

3. Visit `http://localhost:8080` in your browser.

\---

## 🔑 Demo Accounts

Pocketly seeds two pre-configured accounts in `localStorage` on first launch so you can test transfers immediately:

|Account|Email|Handle|Password|Transaction PIN|Initial Balance|
|-|-|-|-|-|-|
|**Demo User**|`demo@pocketly.ph`|`@demo`|`demo1234`|`1234`|`₱8,435.00`|
|**Juan Dela Cruz**|`juan@pocketly.ph`|`@juan`|`demo1234`|`1234`|`₱1,500.00`|

*To reset all balances and transactions back to their initial state, clear `pocketly.db` from your browser's `localStorage` and reload the page.*

\---



## 🛠️ Tech Stack

* **Frontend:** Semantic HTML5, Modern CSS3 (Custom Properties, Grid/Flexbox, `@media print`), Vanilla JavaScript (ES2022+)
* **Storage:** Browser `localStorage` (persistent ledger \& user profiles) and `sessionStorage` (active session)
* **Libraries \& Fonts:**

  * [qrcode-generator](https://cdnjs.com/libraries/qrcode-generator) — Client-side QR code rendering
  * [Plus Jakarta Sans](https://fonts.google.com/specimen/Plus+Jakarta+Sans) \& [Space Mono](https://fonts.google.com/specimen/Space+Mono) — UI and card typography

\---



## ⚠️ Disclaimer

Pocketly is a **front-end educational and portfolio prototype**. All balances, virtual card numbers, fees, and banking channels are simulated locally in the browser and do not process real financial transactions.


# semodroneco.github.io

- `/?d=<code>`: short, branded client links for estimates and invoices. Shows the SEMO Drone Co logo,
  gives text messages a preview card (`preview.png`), and forwards to the Google Apps Script in
  `config.js`.
- `/app/`: the computer version of SEMO Drone Invoices. Sign in with the connection key from the
  phone (Settings → Client links & e-signatures → Computer access). Data syncs with the phone through
  the same Google Apps Script.

To point links at a different Apps Script deployment, edit `config.js` and replace the URL.

Source: `link-site/` in the semo-drone-invoices repository.

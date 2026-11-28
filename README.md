# semodroneco.github.io

Short, branded links for estimates and invoices sent from the SEMO Drone Invoices app.

`https://semodroneco.github.io/?d=<code>` shows the SEMO Drone Co logo and forwards the client to the
estimate/invoice page served by the Google Apps Script (`linkServer` in `config.js`). Text messages
show a preview card with the logo (`preview.png`).

To point links at a different Apps Script deployment, edit `config.js` and replace the URL.

Source: `link-site/` in the semo-drone-invoices repository.

Gate 1: MindShield

Student: Shivanshi Dutt
Live URL: https://mindshield-companion.onrender.com
Repository: https://github.com/shivanshi-d/MindShield

problem
Who uses it: A student who browses with the MindShield Chrome extension, and their parent.

How they do it today without software: A parent who wants to know what manipulative design their student runs into online can either ask, and usually hear "nothing," or install parental-control software that records every site the student visits. The first gives no information. The second is surveillance, and students often work around it.

What MindShield does instead: The extension detects dark patterns on the student's own laptop. The student can choose to share one thing with a parent: the most severe type of dark pattern they encountered that week. Nothing else leaves the browser, and nothing is sent until the student approves it.

Three user actions
1. Student scans a page for dark patterns
The student opens a website (for example, a shopping page with a countdown timer or "only 2 left").
The student clicks the MindShield icon and clicks scan.
The extension reads the text visible on screen and classifies it in the browser.

Result: Dark patterns are highlighted on the page with their category (for example, Urgency or Scarcity). A per-day count of each category is saved in chrome.storage.local on the student's laptop. No data is sent over the network.

2. Student creates a pairing code, reviews the share, and approves it
The student opens the Share with Parent tab and clicks Create a pairing code.
The extension generates a random 8-character code and registers it with the server (POST /api/pairings).
The tab shows exactly what will be sent: the code, the most severe category from the last 7 days, and the date range. It also lists what is not sent.
The student clicks Approve and send (POST /api/shares).

Result: The message "Sent." appears, and one row is saved in the server's database.

3. Parent views the share on the live URL
The parent opens https://mindshield-companion.onrender.com on any computer.
The parent enters the pairing code and clicks View.

Result: The parent sees each shared category, a one-line explanation of it, and the week it covers. The parent can also delete the code and everything shared under it.

Data
Where	What is stored	Leaves the laptop?
Student's browser (chrome.storage.local)	Scan counts per day and per category, per-site counts, pairing code	No
Server database: pairings table	Pairing code, date created	Yes
Server database: shares table	Pairing code, category, period start, period end, date received	Yes, only after approval

No names, emails, URLs or page content are stored on the server. The server rejects any share that contains fields other than code, category, period_start and period_end.

How it is built
Extension (Chrome, Manifest V3): JavaScript. The dark-pattern classifier is TF-IDF with logistic regression, trained in Python with scikit-learn and rewritten in JavaScript (classifier.js, model_data.json) so it runs in the browser. Rule-based checks cover patterns that have no text, such as pre-checked boxes and button size asymmetry.
Companion server: Python and Flask (api/companion/app.py), deployed on Render. It uses Postgres on Render and SQLite when run locally.
Parent page: HTML rendered by the Flask server.
Run it locally
cd api/companion
pip install -r requirements.txt
python3 app.py

Then set COMPANION_URL in extension/companion.js to http://127.0.0.1:5001 and reload the extension at chrome://extensions. Tests: python3 test_companion.py.

What's next after Gate 1
When the student removes a pairing code, delete it from the server too, not only from the browser.
Ignore duplicate shares (same code, category and week) so the parent doesn't see repeats.
Test with students and parents to find out whether one category is enough to start a conversation.
Move off Render's free Postgres before it expires 30 days after creation.
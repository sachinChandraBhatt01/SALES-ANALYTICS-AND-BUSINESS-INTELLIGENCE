# Sales Analytics and Business Intelligence

**BCA Major Project, Amity University, Noida**

| | |
|---|---|
| Student | Sachin Chandra |
| Guide | Vikas Kumar |
| College | Amity University, Noida |

---

## The project in one minute

Many small shops and traders keep their sales in Excel, but they never really study them. Pivot tables and formulas take time and some skill. I wanted a tool where you just drop in the file and it tells you what is going on, including what is wrong with the data itself.

So I built a web app. You upload a CSV or Excel file and it:

1. Guesses which column is revenue, date, product, region and so on. You can correct any guess.
2. Cleans the data and lists every step it took.
3. Fills a missing field (like profit or revenue) only when it can be worked out from the other columns.
4. Shows a dashboard with KPIs, trends, category analysis and a data-quality score.
5. Flags unusual values (anomalies).
6. Does deeper analysis: customer segments (RFM), ABC product classes, seasonal index, a 3-month forecast and discount impact.
7. Gives rule-based recommendations, and each one shows the numbers behind it.
8. Saves everything in PostgreSQL, so you can open an old analysis later without uploading again.

You can also export a PDF report, Excel, JSON or CSV.

## Built with

| Part | Technology | What it does |
|---|---|---|
| Frontend | HTML, CSS, JavaScript, Chart.js | Pages, filters and charts |
| Web server | Node.js + Express | Login, uploads, library, SQL Explorer |
| Analysis | Python, Flask, Pandas, NumPy, openpyxl, ReportLab | Cleaning, all calculations, PDF |
| Database | PostgreSQL 13+ | Stores users and sales (star schema) |

## How the pieces fit

```
Browser  ->  Node/Express  ->  Python (Flask + Pandas)
                  |                    |
                  +---> PostgreSQL <---+
```

- Node handles accounts, file uploads, the library and the SQL Explorer.
- Python does the cleaning and all the maths, then writes the sales rows to the database.
- When you open a saved dataset, Python reads the rows back and runs the analysis again, so nothing is a stale copy.

The database has 15 tables (the sales part follows a star schema), 9 views, 5 functions and 5 triggers. The full design is in [docs/DATABASE.md](docs/DATABASE.md).

## Features

**Data handling**
- Reads `.csv` and `.xlsx` (first sheet only, up to 100 MB or 1,500,000 rows)
- Auto-detects columns, with manual correction
- Cleaning report: duplicates, empty cells, bad dates, text like `$1,234`, and spelling variants such as `laptop` / `Laptop`

**Dashboard**
- KPIs: revenue, orders, average order value, profit, margin, growth, data-quality score
- Filters, click-to-filter charts, drill-down from year to month to day
- Month-vs-month and year-vs-year comparison (incomplete months are skipped on purpose)

**Analysis**
- Anomaly detection using the IQR rule and a rolling average
- RFM customer segments (recency, frequency, monetary value)
- ABC product classes, product matrix, seasonality, 3-month forecast, discount impact
- Recommendations with the evidence shown next to each one

**Other**
- My Library: saved datasets, saved filter views, past reports
- SQL Explorer with 28 ready-made queries (JOINs, window functions, CTEs, ROLLUP and more)
- Sign-up and login, light and dark themes

The data-quality score and the health score are formulas I designed myself for this project. They are not an industry standard, and the app explains how each one is calculated.

## Missing columns are fine

Your file does not need every column. If something can be worked out, the app does it.

| If this is missing | It is calculated from |
|---|---|
| Revenue | quantity x unit price (discount included), or total cost + profit |
| Total cost | cost per unit x quantity, or revenue - profit |
| Profit | revenue - total cost |
| Quantity | revenue / unit price, only if the results are whole numbers |
| Unit price | revenue / quantity |
| Empty category | other rows of the same product, if they all agree |

Rules I followed:

- Values you gave are never overwritten. Only empty cells are filled.
- If a column already has data, the formula must match at least 90% of the checkable rows (and at least 3 rows) before I trust it.
- An empty discount means no discount.
- Dates, regions and customers are never guessed.

Note: when cost is worked out as revenue - profit, it contains whatever your profit column already subtracted. The dashboard has a small table showing where each field came from (your file or a calculation).

## How to run it

You need Node.js 18+, Python 3.10+ and PostgreSQL 13+. For PostgreSQL you can use the normal installer, `sudo apt install postgresql` on Linux, or `docker compose up -d` (password is `ssa_pass`).

**1. Install dependencies**

```
npm install
python -m venv venv
venv\Scripts\activate          # Windows
source venv/bin/activate       # Mac / Linux
pip install -r requirements.txt
```

**2. Settings:** copy `.env.example` to `.env` and fill in `DB_PASSWORD`.

**3. Create the database**

```
npm run db:setup
npm run db:seed      # optional, adds demo data
```

**4. Start both servers** (two terminals)

```
python analytics/service.py
npm start
```

Open http://localhost:3000. After seeding, sign in with `demo@smartsales.demo` / `DemoPass123`.

## Project layout

```
analytics/     Python: cleaning, KPIs, anomalies, deep dive, PDF
server/        Node server, login, library API
public/        pages, styles, browser JavaScript
database/      schema, views, functions, triggers, queries, demo data
sample_data/   made-up CSV files for trying things out
tests/         automated tests
docs/          user guide, database notes, demo and viva notes
```

## Settings in `.env`

| Name | Default | What it controls |
|---|---|---|
| `DB_HOST`, `DB_PORT` | 127.0.0.1, 5432 | where PostgreSQL runs |
| `DB_USER`, `DB_PASSWORD` | postgres, empty | database login |
| `DB_NAME` | smart_sales_db | database name |
| `PORT`, `HOST` | 3000, 127.0.0.1 | the website |
| `PY_PORT`, `PY_URL` | 5001, http://127.0.0.1:5001 | the Python service |
| `SSA_WORK_DIR` | system temp folder | temporary upload files |
| `NODE_ENV`, `TRUST_PROXY` | empty | only when hosting behind a proxy |

Useful commands: `npm run db:status`, `npm run db:docs`, `npm run db:reset -- --yes` (wipes everything), and `npm run users -- list | reset-password <email> <pw> | delete <email>`.

## Security

- Passwords are hashed with scrypt, and session cookies are HttpOnly
- All SQL uses placeholders, never string building
- The SQL Explorer runs only the built-in queries, inside read-only transactions
- Each user can see only their own data

## Tests

```
python tests/run_all.py
```

Add `--large` for the 100,000-row tests, or `--skip-node` to run only the Python side. PostgreSQL must be running because the tests use their own database, `smart_sales_test`. Without PostgreSQL, the database tests are skipped.

These tests do not check how the pages look in a real browser. For that there is an optional Playwright script in `tests/browser/ui_test.js`.

## If something goes wrong

| Problem | What to try |
|---|---|
| Cannot connect to PostgreSQL | Check that the service is running |
| Connection refused for user | Check `DB_PASSWORD` in `.env` |
| Database or table missing | Run `npm run db:setup` |
| `No module named psycopg2` | Activate the venv, then `pip install -r requirements.txt` |
| Analysis service not reachable | Start `python analytics/service.py` |
| Charts are empty | Chart.js loads from the internet, check your connection |
| `.xls` not supported | Save the file as `.xlsx` first |
| No revenue found | Map a revenue column, or map both quantity and unit price |
| Port 3000 is busy | Put `PORT=3001` in `.env` |

## Known limitations

- Only `.csv` and `.xlsx` (first sheet), up to 100 MB or 1,500,000 rows
- No free-typed SQL, so one user can never see another user's data
- Ambiguous dates are read as dd/mm/yyyy
- An anomaly means "unusual", not "wrong"
- No email verification and no emailed password reset
- Not ready for public hosting
- The sample data is made up

## Future ideas

- Read every sheet of an Excel workbook
- Password reset by email
- Scheduled reports sent by email
- Better forecasting models

---

*Developed by Sachin Chandra under the guidance of Vikas Kumar, Amity University, Noida.*# SALES-ANALYTICS-AND-BUSINESS-INTELLIGENCE

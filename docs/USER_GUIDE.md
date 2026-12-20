# User guide

This is for someone opening the app for the first time. You give it a sales file, and it shows how the business is doing, points out problems in the data, and suggests what to do next. Every number comes from your own file.

## Before you begin

PostgreSQL must be running, and both programs must be started: `python analytics/service.py` and `npm start`. Then go to http://localhost:3000. (Setup details are in the README.)

## 0. Make an account

- On first use choose **Create account** and enter a name, an email and a password (at least 8 characters, with a letter and a number).
- Later, use **Sign in**. Only tick *Keep me signed in* on a device that is yours.
- Your files and reports are private to your account. The round menu at the top right holds the Activity log, Account settings and Sign out.
- If you forget your password, there is no email reset yet. Whoever runs the app can reset it with the `users` command described in the README.

## 1. Upload a file

- Drag a `.csv` or `.xlsx` onto the box, or click **Choose file** (100 MB at most).
- No file handy? Use one of the **Sample** buttons. They load made-up data for practice.
- The best file has one row per sale and at least one money column. Dates, products, categories and regions make the results much richer.

## 2. Check the column mapping

You will see the first 10 rows and the app's guess for what each column means.

- If a guess is wrong, pick the right column from the drop-down.
- If your file simply does not have something (profit, for example), leave it as "not available". That analysis is skipped and the app tells you why. It never invents numbers.
- With quantity and unit price but no revenue column, map those two and revenue is worked out for you.
- Leave **Remove exact duplicate rows** ticked unless repeated rows are genuine separate sales.

Under the drop-downs the app lists what it will be able to calculate with your choices. After the analysis, open **Where do these numbers come from?** on the Overview to see which fields came from your file and which were calculated.

Click **Analyze data** when you are happy.

## 3. Read the dashboard

Use the menu on the left to move around.

- **Overview**: the key numbers. "N/A" means your data cannot answer that one (hover to see the reason).
- **Trends, Categories, Products, Regions**: charts and tables.
- **Comparison**: this month against last month, this year against last year. Incomplete months are left out.
- **Data quality**: a score out of 100 and what to fix in the file.
- **Anomalies**: unusual days, months or products. Unusual is not the same as wrong, so take a look before deciding.
- **Insights and recommendations**: findings in plain language, each with the numbers behind it.

## 4. Filter

The bar at the top lets you narrow things down by period, product, category and region. The whole page and every export follow the filters. **Reset all filters** brings everything back. If nothing matches, you get a "No rows match" page rather than an error.

## 5. Export

- **PDF report** (top right): a printable report for the current filters, charts included.
- **More > Excel**: every table for the current filters.
- **More > JSON**: the raw results.
- **More > Print**: print the page.

## 6. Your saved work (My Library)

- Each analysis is saved automatically, and you will see a green confirmation. Open **My Library** later and carry on without uploading again.
- On a dashboard, set your filters and click **Save view** to keep that exact selection with a name and a note. Open it from Details and the filters come back.
- Details also lists the key findings and every PDF or Excel report you made, so you can download them again.
- **Verify with SQL** asks the database to recompute the main numbers and compare them with the dashboard. **Cleaned data (CSV)** downloads the rows after cleaning.
- **Delete** removes a dataset and everything attached to it for good.

## 7. SQL Explorer

- Choose a dataset, then a query. Each one explains the question it answers and the SQL ideas it uses.
- **Run query** shows the result. **Copy SQL** lets you paste it into psql or pgAdmin. These queries only read data and cannot change anything.
- The **Database design** tab shows the tables, keys, views, functions and triggers.

## Messages you may see

| Message | What it means |
|---|---|
| "Map a Revenue column..." | Pick the column with the sale amounts, or map both quantity and unit price |
| "N/A" on a card | That number cannot be worked out from your data |
| "No rows match these filters" | Widen the period or remove a filter |
| "Analysis has expired" | Upload and analyze the file again |

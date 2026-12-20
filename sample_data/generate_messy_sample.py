"""
generate_messy_sample.py - creates sample_sales_messy.csv (SYNTHETIC demo data, not from a real business).

The file is small and has KNOWN problems so that the data quality score and anomaly detection
can be demonstrated and checked:

  * about 3% blank cells in Region / Category, and 5 blank amounts
  * 12 exact duplicate rows
  * 6 impossible dates ("31/02/2024", "not a date") and 8 text values in the quantity column ("abc", "12kg")
  * 10 rows with negative or zero quantity, and rows whose amount does not equal qty x price
  * the same product spelled in different ways ("laptop", "Laptop ")
  * ONE very large order on 2024-05-14 (a sales spike) and a product ("Desk Lamp") whose sales collapse in the last 3 months
  * columns: Order ID, Order Date, Product, Category, Region, Qty, Unit Price, Sales Amount, Profit

Run:  python sample_data/generate_messy_sample.py
"""
import os
import numpy as np
import pandas as pd

rng = np.random.default_rng(7)  # fixed seed: the same file every time
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sample_sales_messy.csv")

products = {  # name: (category, unit price, cost ratio)
    "Laptop": ("Electronics", 32000, 0.78), "Headphones": ("Electronics", 2500, 0.55),
    "Office Chair": ("Furniture", 7800, 0.70), "Desk Lamp": ("Furniture", 900, 0.50),
    "Notebook Pack": ("Stationery", 250, 0.45), "Backpack": ("Accessories", 1800, 0.60),
}
regions = ["North", "South", "East", "West"]
days = pd.date_range("2023-07-01", "2024-06-30", freq="D")

rows = []
order = 5000
for day in days:
    for _ in range(rng.integers(1, 4)):
        name = rng.choice(list(products))
        if name == "Desk Lamp" and day >= pd.Timestamp("2024-04-01") and rng.random() < 0.85:
            continue  # Desk Lamp sales collapse in Apr-Jun 2024
        cat, price, cost = products[name]
        qty = int(rng.integers(1, 6))
        amount = qty * price
        rows.append([f"ORD{order}", day, name, cat, rng.choice(regions), qty, price, amount, round(amount * (1 - cost), 2)])
        order += 1

df = pd.DataFrame(rows, columns=["Order ID", "Order Date", "Product", "Category", "Region", "Qty", "Unit Price", "Sales Amount", "Profit"])

# one very large order (a sales spike) on 2024-05-14
spike = ["ORD9999", pd.Timestamp("2024-05-14"), "Laptop", "Electronics", "North", 40, 32000, 40 * 32000, 40 * 32000 * 0.22]
df.loc[len(df)] = spike

df["Order Date"] = df["Order Date"].dt.strftime("%Y-%m-%d")
df = df.astype(object)
n = len(df)

def pick(k):
    return rng.choice(n, size=k, replace=False)

for col in ("Region", "Category"):  # blanks
    df.loc[pick(int(n * 0.03)), col] = ""
df.loc[pick(5), "Sales Amount"] = ""
df.loc[pick(8), "Qty"] = rng.choice(["abc", "12kg", "n/a"], size=8)  # text in numeric columns
bad_dates = pick(6)
df.loc[bad_dates, "Order Date"] = ["31/02/2024", "not a date", "2024-13-45", "31/02/2024", "??", "yesterday"]
neg = pick(10)
df.loc[neg, "Qty"] = rng.choice(["-1", "-2", "0"], size=10)
mismatch = pick(15)
df.loc[mismatch, "Sales Amount"] = [str(int(float(v) * 1.5)) if str(v).replace(".", "", 1).isdigit() else v
                                    for v in df.loc[mismatch, "Sales Amount"]]
lap = df.index[df["Product"] == "Laptop"]
df.loc[lap[::5], "Product"] = "laptop"  # different spellings of the same product
df.loc[lap[1::9], "Product"] = "Laptop "
df = pd.concat([df, df.sample(12, random_state=3)], ignore_index=True)  # exact duplicates
df = df.sample(frac=1, random_state=5).reset_index(drop=True)  # shuffle
df.to_csv(OUT, index=False)
print(f"Wrote {OUT} with {len(df)} rows.")

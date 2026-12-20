"""
Creates SYNTHETIC sales data for testing. The numbers are random (fixed seed), not from a real business.
Run:  python sample_data/generate_sample_data.py
"""
import os
import numpy as np
import pandas as pd

rng = np.random.default_rng(42)
OUT = os.path.dirname(os.path.abspath(__file__))

# (product, category, unit price, unit cost, popularity weight)
PRODUCTS = [
    ("Wireless Mouse", "Electronics", 799, 520, 9), ("Bluetooth Headphones", "Electronics", 2499, 1650, 7),
    ("Smartphone Case", "Electronics", 399, 180, 10), ("Power Bank", "Electronics", 1499, 1000, 6),
    ("Laptop Stand", "Electronics", 1199, 760, 4), ("Office Chair", "Furniture", 6999, 5100, 3),
    ("Study Desk", "Furniture", 8999, 6600, 2), ("Bookshelf", "Furniture", 5499, 4300, 2),
    ("Notebook Pack", "Stationery", 249, 120, 12), ("Gel Pen Set", "Stationery", 149, 70, 14),
    ("Desk Organizer", "Stationery", 499, 270, 6), ("Water Bottle", "Home & Kitchen", 599, 280, 9),
    ("Lunch Box", "Home & Kitchen", 699, 390, 7), ("Coffee Mug", "Home & Kitchen", 349, 150, 8),
    ("Cookware Set", "Home & Kitchen", 3999, 2900, 3), ("Yoga Mat", "Sports", 899, 450, 5),
    ("Dumbbell Set", "Sports", 2999, 2100, 3), ("Running Shoes", "Sports", 3499, 2300, 4),
]
REGIONS = {"North": 1.3, "South": 1.1, "East": 0.8, "West": 1.2, "Central": 0.6}
CUSTOMERS = [f"CUST{n:04d}" for n in range(1, 301)]

dates = pd.date_range("2023-01-01", "2024-12-31", freq="D")
rows, order_no = [], 1000
for d in dates:
    # More orders in Oct-Dec (festive season), more at weekends, mild growth over time.
    season = 1.5 if d.month in (10, 11, 12) else (0.85 if d.month in (2, 3) else 1.0)
    weekend = 1.2 if d.weekday() >= 5 else 1.0
    growth = 1 + 0.35 * (d - dates[0]).days / len(dates)
    n_orders = rng.poisson(4.0 * season * weekend * growth)
    for _ in range(n_orders):
        order_no += 1
        cust = rng.choice(CUSTOMERS)
        region = rng.choice(list(REGIONS), p=np.array(list(REGIONS.values())) / sum(REGIONS.values()))
        for _ in range(rng.integers(1, 3)):
            w = np.array([p[4] for p in PRODUCTS], dtype=float)
            name, cat, price, cost, _w = PRODUCTS[rng.choice(len(PRODUCTS), p=w / w.sum())]
            qty = int(rng.integers(1, 5))
            disc = float(rng.choice([0, 0, 0, 5, 10, 15, 20], p=[.3, .2, .15, .15, .1, .06, .04]))
            revenue = round(qty * price * (1 - disc / 100), 2)
            total_cost = round(qty * cost * rng.uniform(0.97, 1.03), 2)
            rows.append([f"ORD{order_no}", d.strftime("%Y-%m-%d"), cust, region, cat, name, qty, price, disc,
                         revenue, total_cost, round(revenue - total_cost, 2)])

cols = ["Order ID", "Order Date", "Customer ID", "Region", "Category", "Product Name", "Quantity",
        "Unit Price", "Discount %", "Sales Amount", "Total Cost", "Profit"]
df = pd.DataFrame(rows, columns=cols)

# Inject realistic data problems so the cleaning features can be demonstrated.
miss_idx = rng.choice(df.index, 40, replace=False)
df.loc[miss_idx[:20], "Region"] = np.nan
df.loc[miss_idx[20:], "Customer ID"] = np.nan
dups = df.sample(25, random_state=1)
df = pd.concat([df, dups], ignore_index=True).sample(frac=1, random_state=2).reset_index(drop=True)
df = df.sort_values("Order Date", kind="stable").reset_index(drop=True)
df.to_csv(os.path.join(OUT, "sample_sales_synthetic.csv"), index=False)

# Second file with different column names, no profit/region/customer/order id: tests flexibility.
alt = df.drop_duplicates()[["Order Date", "Product Name", "Category", "Quantity", "Unit Price"]].copy()
alt.columns = ["Sale Date", "Item", "Type", "Qty", "Price"]
alt["Sale Date"] = pd.to_datetime(alt["Sale Date"]).dt.strftime("%d/%m/%Y")
alt = alt.head(1500)
alt.to_csv(os.path.join(OUT, "sample_sales_alt_columns.csv"), index=False)
print("rows:", len(df), len(alt))

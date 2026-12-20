# Instructions

- Following Playwright test failed.
- Explain why, be concise, respect Playwright best practices.
- Provide a snippet of code with the fix, if possible.

# Test info

- Name: 20-flows.spec.ts >> till flows (admin) >> M-Pesa STK (mock) sale
- Location: specs/20-flows.spec.ts:121:3

# Error details

```
Test timeout of 120000ms exceeded.
```

# Page snapshot

```yaml
- generic [ref=f1e3]:
  - banner [ref=f1e4]:
    - generic [ref=f1e5]:
      - generic [ref=f1e6]: M
      - generic [ref=f1e7]:
        - paragraph [ref=f1e8]: Mama Njeri Duka
        - paragraph [ref=f1e9]: Point of Sale
    - textbox "Search products" [ref=f1e12]:
      - /placeholder: Search products…
    - generic [ref=f1e13]:
      - generic "Local time" [ref=f1e14]: 10:31
      - generic [ref=f1e15]:
        - generic [ref=f1e16]: System Admin
        - generic [ref=f1e17]: Admin
      - button "Log out" [ref=f1e18]
  - generic [ref=f1e22]:
    - navigation "Main" [ref=f1e23]:
      - button "Sell" [ref=f1e24]
      - button "Orders" [ref=f1e30]
      - button "Quotes" [ref=f1e33]
      - button "Lay-by" [ref=f1e37]
      - button "Customers" [ref=f1e43]
      - button "Design" [ref=f1e48]
      - button "Inventory" [ref=f1e55]
      - button "Suppliers" [ref=f1e60]
      - button "Shifts" [ref=f1e66]
      - button "Time" [ref=f1e72]
      - button "Transfers" [ref=f1e76]
      - button "Reports" [ref=f1e80]
      - button "M-Pesa check" [active] [ref=f1e83]
      - button "Expenses" [ref=f1e88]
      - button "Books" [ref=f1e92]
      - button "Promotions" [ref=f1e95]
      - button "People" [ref=f1e99]
      - button "Settings" [ref=f1e105]
      - button "Help" [ref=f1e109]
    - main [ref=f1e117]:
      - generic [ref=f1e119]:
        - generic [ref=f1e120]:
          - generic [ref=f1e121]:
            - generic [ref=f1e122]:
              - heading "Check M-Pesa codes" [level=2] [ref=f1e123]
              - paragraph [ref=f1e124]: Codes typed by hand at the till, checked against your M-Pesa statement.
            - generic [ref=f1e125]:
              - button "Import M-Pesa statement" [ref=f1e126]
              - button "Import M-Pesa statement" [ref=f1e127]
          - generic [ref=f1e131]:
            - paragraph [ref=f1e132]: "From the M-Pesa portal, download your statement as CSV or Excel and choose it here. PDF statements cannot be read: download CSV or Excel instead."
            - paragraph [ref=f1e133]: No statement imported yet.
        - heading "No M-Pesa codes have been typed by hand yet." [level=3] [ref=f1e141]
```
# Builds docs/onboarding/PG-Manager-onboarding-template.xlsx (the sheet a new client fills in).
# Usage: python scripts/make_onboarding_template.py docs/onboarding/PG-Manager-onboarding-template.xlsx
import sys
from openpyxl import Workbook
from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
from openpyxl.worksheet.datavalidation import DataValidation
from openpyxl.comments import Comment
from openpyxl.utils import get_column_letter

OUT = sys.argv[1]
F = "Arial"
BRAND = "2E7D6B"
head_font = Font(name=F, bold=True, color="FFFFFF", size=11)
head_fill = PatternFill("solid", fgColor=BRAND)
req_fill = PatternFill("solid", fgColor="1F5C4F")
input_fill = PatternFill("solid", fgColor="FFF9DB")
ex_font = Font(name=F, italic=True, color="7A7A7A")
ex_fill = PatternFill("solid", fgColor="EFEFEF")
body = Font(name=F, size=11)
thin = Side(style="thin", color="D0D0D0")
box = Border(left=thin, right=thin, top=thin, bottom=thin)
wrap = Alignment(wrap_text=True, vertical="top")
ROWS = 300  # rows prepared for filling

wb = Workbook()

# ---------------- How to fill ----------------
ws = wb.active
ws.title = "How to fill"
ws.sheet_view.showGridLines = False
ws.column_dimensions["A"].width = 4
ws.column_dimensions["B"].width = 100
lines = [
    ("PG Manager — Onboarding sheet", Font(name=F, bold=True, size=18, color=BRAND)),
    ("Fill this once. We load everything into the app for you, so your team can start on day one.", Font(name=F, size=12)),
    ("", None),
    ("HOW TO FILL", Font(name=F, bold=True, size=12, color=BRAND)),
    ("1.  Go through the tabs in order: 1 PGs → 2 Rooms and beds → 3 Tenants → 4 Rent pending → 5 Staff → 6 Electricity meters.", body),
    ("2.  Type only in the light-yellow cells. Dark-green column headings must be filled; light-green ones are optional.", body),
    ("3.  The grey row in each tab is an EXAMPLE. Type over it or leave it — we skip it.", body),
    ("4.  Where a cell has a small arrow, pick from the list instead of typing (PG names, Yes/No, etc.).", body),
    ("5.  Write dates as DD-MM-YYYY (e.g. 05-01-2026). Write money as plain numbers, no ₹ sign or commas (e.g. 6500).", body),
    ("6.  Mobile numbers: 10 digits, no +91 and no spaces (e.g. 9876543210).", body),
    ("7.  Not sure or don't have it? Leave it blank. Only the dark-green columns are needed to start.", body),
    ("", None),
    ("IMPORTANT — AADHAAR AND PRIVACY", Font(name=F, bold=True, size=12, color="B3261E")),
    ("•  NEVER write the full 12-digit Aadhaar number anywhere in this sheet. Only the LAST 4 digits, if you have them.", Font(name=F, bold=True, size=11)),
    ("•  Do not put Aadhaar photos, agreements or police forms inside this sheet. Send them separately (see below)", body),
    ("    — or simply add them later inside the app, on each tenant's page, using the phone camera.", body),
    ("•  We use this data only to set up your PG Manager account.", body),
    ("", None),
    ("WHAT TO SEND BACK", Font(name=F, bold=True, size=12, color=BRAND)),
    ("•  This file, filled in.", body),
    ("•  Optional: a folder of tenant photos / documents, each file named with the tenant's mobile number,", body),
    ("    e.g.  9876543210-photo.jpg,  9876543210-aadhaar.pdf,  9876543210-agreement.pdf", body),
    ("", None),
    ("WHAT HAPPENS NEXT", Font(name=F, bold=True, size=12, color=BRAND)),
    ("•  We check the sheet and call you about anything that doesn't add up (e.g. two tenants on one bed).", body),
    ("•  We load it and send login details: one for the owner, one for each manager (from tab 5).", body),
    ("•  Each manager sees only the PG(s) you assign them in tab 5.", body),
    ("", None),
    ("Colour guide", Font(name=F, bold=True, size=12, color=BRAND)),
]
r = 1
for text, font in lines:
    c = ws.cell(row=r, column=2, value=text)
    if font: c.font = font
    c.alignment = Alignment(wrap_text=True, vertical="center")
    r += 1
legend = [
    ("Must fill (column heading)", req_fill, Font(name=F, bold=True, color="FFFFFF")),
    ("Optional (column heading)", head_fill, Font(name=F, bold=True, color="FFFFFF")),
    ("Type here", input_fill, body),
    ("Example row — type over it or leave it", ex_fill, ex_font),
]
for text, fill, font in legend:
    c = ws.cell(row=r, column=2, value=text); c.fill = fill; c.font = font; c.border = box
    r += 1

# ---------------- generic sheet builder ----------------
def sheet(title, intro, cols, example):
    """cols: list of (header, width, required, kind, help, options)"""
    s = wb.create_sheet(title)
    s.sheet_view.showGridLines = True
    s.cell(row=1, column=1, value=intro).font = Font(name=F, italic=True, size=11, color="444444")
    s.row_dimensions[1].height = 30
    s.cell(row=1, column=1).alignment = Alignment(wrap_text=False, vertical="center")
    for i, (h, w, req, kind, help_, opts) in enumerate(cols, start=1):
        col = get_column_letter(i)
        c = s.cell(row=2, column=i, value=h + (" *" if req else ""))
        c.font = head_font
        c.fill = req_fill if req else head_fill
        c.alignment = Alignment(wrap_text=True, vertical="center", horizontal="center")
        c.border = box
        if help_:
            c.comment = Comment(help_, "PG Manager"); c.comment.width = 260; c.comment.height = 90
        s.column_dimensions[col].width = w
        # example row
        e = s.cell(row=3, column=i, value=example[i - 1])
        e.font = ex_font; e.fill = ex_fill; e.border = box
        for rr in range(4, 4 + ROWS):
            x = s.cell(row=rr, column=i)
            x.fill = input_fill; x.border = box; x.font = body
        rng = f"{col}3:{col}{3 + ROWS}"
        if kind == "date":
            for rr in range(3, 4 + ROWS): s.cell(row=rr, column=i).number_format = "DD-MM-YYYY"
            dv = DataValidation(type="date", operator="greaterThan", formula1="DATE(1990,1,1)", allow_blank=True,
                                showErrorMessage=True, errorTitle="Date", error="Type a date like 05-01-2026")
            dv.add(rng); s.add_data_validation(dv)
        elif kind == "money":
            for rr in range(3, 4 + ROWS): s.cell(row=rr, column=i).number_format = "#,##0"
            dv = DataValidation(type="whole", operator="between", formula1="0", formula2="10000000", allow_blank=True,
                                showErrorMessage=True, errorTitle="Amount", error="Whole rupees only, no ₹ or commas, e.g. 6500")
            dv.add(rng); s.add_data_validation(dv)
        elif kind == "number":
            dv = DataValidation(type="decimal", operator="greaterThanOrEqual", formula1="0", allow_blank=True,
                                showErrorMessage=True, errorTitle="Number", error="Type a number, e.g. 12450")
            dv.add(rng); s.add_data_validation(dv)
        elif kind == "mobile":
            for rr in range(3, 4 + ROWS): s.cell(row=rr, column=i).number_format = "@"
            dv = DataValidation(type="textLength", operator="equal", formula1="10", allow_blank=True,
                                showErrorMessage=True, errorTitle="Mobile number", error="10 digits, no +91 or spaces, e.g. 9876543210")
            dv.add(rng); s.add_data_validation(dv)
        elif kind == "last4":
            for rr in range(3, 4 + ROWS): s.cell(row=rr, column=i).number_format = "@"
            dv = DataValidation(type="textLength", operator="equal", formula1="4", allow_blank=True,
                                showErrorMessage=True, errorTitle="Aadhaar — last 4 digits ONLY",
                                error="Only the LAST 4 digits. Never the full Aadhaar number.")
            dv.add(rng); s.add_data_validation(dv)
        elif kind == "text":
            for rr in range(3, 4 + ROWS): s.cell(row=rr, column=i).number_format = "@"
        elif kind == "list":
            dv = DataValidation(type="list", formula1=opts, allow_blank=True, showErrorMessage=True,
                                errorTitle="Pick from the list", error="Please pick a value from the drop-down list.")
            dv.add(rng); s.add_data_validation(dv)
        if kind in ("long",):
            for rr in range(3, 4 + ROWS): s.cell(row=rr, column=i).alignment = wrap
    s.row_dimensions[2].height = 42
    s.freeze_panes = "B3"
    return s

PG_LIST = "='1 PGs'!$A$3:$A$303"
YESNO = '"Yes,No"'

sheet("1 PGs", "One row per PG / hostel building.", [
    ("PG name", 26, True, None, "The name your staff and tenants use, e.g. Sunrise PG. Each PG name must be different.", None),
    ("Full address", 40, True, "long", None, None),
    ("City / area", 18, True, None, None, None),
    ("Pincode", 10, False, "text", None, None),
    ("For", 14, False, "list", "Who stays here.", '"Boys,Girls,Co-living"'),
    ("Rent due on (day of month)", 14, False, "number", "Day rent is due each month, e.g. 5 for the 5th.", None),
    ("Electricity rate (₹ per unit)", 14, False, "number", "What you charge tenants per unit, e.g. 9. Leave blank if electricity is included in rent.", None),
    ("Food included?", 12, False, "list", None, YESNO),
    ("Notes", 30, False, "long", None, None),
], ["Sunrise PG", "12, MG Road, near City Mall, Kothrud", "Pune", "411038", "Boys", 5, 9, "Yes", "Wi-Fi password changes monthly"])

sheet("2 Rooms and beds", "One row per BED (a 3-sharing room = 3 rows). Rent is per bed.", [
    ("PG name", 22, True, "list", "Pick the PG from the list (it comes from tab 1).", PG_LIST),
    ("Room name / number", 14, True, "text", "As painted on the door, e.g. 101 or G-2.", None),
    ("Floor", 8, False, "text", None, None),
    ("Room type", 14, False, "list", None, '"AC,Non-AC"'),
    ("Sharing", 10, False, "list", "How many beds in this room.", '"1,2,3,4,5,6"'),
    ("Bed name", 10, True, "text", "A, B, C … or 1, 2, 3. Must be different inside the same room.", None),
    ("Monthly rent for this bed (₹)", 14, True, "money", "Rent for this one bed, e.g. 6500.", None),
    ("Bed is now", 14, True, "list", "Occupied = someone stays here today (list them in tab 3).", '"Occupied,Empty,Under repair"'),
    ("Room's own electricity meter number", 22, False, "text", "Only if this room has its own meter. Leave blank for the other beds of the same room.", None),
], ["Sunrise PG", "101", "1", "AC", "3", "A", 6500, "Occupied", "MSEB-4471029"])

sheet("3 Tenants", "Only people staying NOW. One row per person.", [
    ("Full name", 24, True, None, "As on their ID.", None),
    ("Mobile", 14, True, "mobile", "10 digits. This is how we recognise the tenant — must be different for each.", None),
    ("PG name", 20, True, "list", None, PG_LIST),
    ("Room", 9, True, "text", "Same as in tab 2.", None),
    ("Bed", 7, True, "text", "Same as in tab 2.", None),
    ("Staying since", 13, True, "date", "Move-in date.", None),
    ("Security deposit taken (₹)", 13, False, "money", None, None),
    ("Email", 24, False, None, None, None),
    ("Date of birth", 13, False, "date", None, None),
    ("Gender", 10, False, "list", None, '"Male,Female,Other"'),
    ("Home address (permanent)", 34, False, "long", None, None),
    ("Work place / college", 22, False, None, None, None),
    ("Emergency contact name", 20, False, None, "Parent / guardian / relative.", None),
    ("Emergency contact mobile", 14, False, "mobile", None, None),
    ("Aadhaar — LAST 4 digits only", 12, False, "last4", "ONLY the last 4 digits. Never the full number. Aadhaar is checked inside the app by scanning the QR code on the card.", None),
    ("Aadhaar copy collected?", 12, False, "list", None, YESNO),
    ("Police verification", 14, False, "list", "Done = police verification completed. Applied = form submitted, result pending.", '"Done,Applied,Not done"'),
    ("Rental agreement signed?", 12, False, "list", None, YESNO),
    ("Agreement end date", 13, False, "date", None, None),
    ("Notes", 28, False, "long", None, None),
], ["Arjun Rao", "9876543210", "Sunrise PG", "101", "A", "10-03-2026", 13000, "arjun@example.com", "04-05-2001", "Male",
    "Flat 3, Shanti Nagar, Nagpur 440010", "Infosys, Hinjewadi", "Ramesh Rao", "9822001122", "9012", "Yes", "Applied", "Yes", "09-03-2027", "Veg food only"])

sheet("4 Rent pending", "Only rent that is still UNPAID today (fully or partly). Paid months: no need to list.", [
    ("Tenant mobile", 14, True, "mobile", "Same mobile as in tab 3.", None),
    ("Tenant name", 22, False, None, "Just to help you; we match on mobile.", None),
    ("Month (MM-YYYY)", 12, True, "text", "Which month's rent, e.g. 11-2026.", None),
    ("Rent for that month (₹)", 13, True, "money", None, None),
    ("Already paid (₹)", 13, False, "money", "If they paid part of it. Leave blank if nothing paid.", None),
    ("Electricity / other dues (₹)", 13, False, "money", None, None),
    ("Notes", 30, False, "long", "e.g. promised to pay by 20th.", None),
], ["9876543210", "Arjun Rao", "11-2026", 6500, 3000, 450, "Will pay balance with Dec rent"])

sheet("5 Staff", "Managers, cooks, cleaners, guards… Managers get an app login for the PG(s) you list.", [
    ("Full name", 22, True, None, None, None),
    ("Mobile", 14, True, "mobile", None, None),
    ("Role", 14, True, "list", "Manager = gets an app login. Others are listed for attendance and salary only.", '"Manager,Cook,Cleaner,Security,Other"'),
    ("Works at PG", 20, True, "list", "If a manager handles several PGs, add one row per PG.", PG_LIST),
    ("Email for app login", 26, False, None, "Managers only. The login invitation is sent here.", None),
    ("Monthly salary (₹)", 13, False, "money", None, None),
    ("Joined on", 13, False, "date", None, None),
    ("Notes", 26, False, "long", None, None),
], ["Suresh Patil", "9988776655", "Manager", "Sunrise PG", "suresh.manager@example.com", 18000, "01-01-2025", ""])

sheet("6 Electricity meters", "Latest meter reading for each meter, so the first bill starts from the right number.", [
    ("PG name", 20, True, "list", None, PG_LIST),
    ("Room (or 'Common')", 14, True, "text", "Room number, or Common for a shared meter.", None),
    ("Meter number", 20, True, "text", "Printed on the meter / on the electricity bill.", None),
    ("Last reading (units)", 14, True, "number", "The number shown on the meter, e.g. 12450.", None),
    ("Reading date", 13, True, "date", None, None),
    ("Notes", 28, False, "long", None, None),
], ["Sunrise PG", "101", "MSEB-4471029", 12450, "01-12-2026", ""])

# example dates as real dates
import datetime as dt
def setd(t, cell, d):
    wb[t][cell].value = dt.datetime.strptime(d, "%d-%m-%Y")
setd("3 Tenants", "F3", "10-03-2026"); setd("3 Tenants", "I3", "04-05-2001"); setd("3 Tenants", "S3", "09-03-2027")
setd("5 Staff", "G3", "01-01-2025"); setd("6 Electricity meters", "E3", "01-12-2026")
for t in wb.sheetnames:
    wb[t].sheet_properties.tabColor = BRAND if t == "How to fill" else "8FC9B9"
wb.save(OUT)
print("saved", OUT)

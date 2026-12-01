# Shop PC photo receiver

Phones with the photo app send every saved photo to this PC automatically.
Photos go to an **inbox folder**, not into Prime directly. Check them, then move them
into the Prime ERP photos folder yourself.

## One-time setup on the shop PC (about 10 minutes)

1. **Install Python 3** from python.org. During install, tick **"Add python.exe to PATH"**.
2. **Install Tailscale** from tailscale.com/download and sign in. Make a free account for the shop.
3. In the Tailscale admin website (login.tailscale.com, **DNS** page), turn on **MagicDNS** and **HTTPS Certificates**.
4. Copy this `pc-receiver` folder to the PC, for example `C:\PhotoReceiver`.
5. Double-click **`start-receiver.bat`**. The first run creates `config.json` and opens the admin page.
6. Open `config.json` in Notepad and set:
   - `pc_name`: any name, for example `"Shreedevi Shop PC"`
   - `inbox_folder`: where photos should land, for example `"D:\\Photos Inbox"` (use double backslashes)
   - `prime_photos_folder` (optional): the real Prime photos folder. It is only **read**, so the
     receiver can warn you when a filename already exists there.

   Close the window and double-click `start-receiver.bat` again.

**Start automatically with Windows:** press Win+R, type `shell:startup`, and put a shortcut to
`start-receiver.bat` in that folder.

## Adding a phone (about 1 minute per phone)

1. On the phone, install **Tailscale** from the App Store and sign in to the **same** shop account.
   Leave it switched on.
2. On the PC admin page (http://localhost:8766), type the phone's name and click **Add phone**. A QR code appears.
3. In the photo app on the phone, go to **Settings → Send to shop PC**, type the phone name, then tap
   **Scan QR code on shop PC**.

That's it. From now on, every photo saved on that phone appears in the inbox within a few seconds.
The camera screen shows a small **PC ✓** when everything has been sent, or **PC 3↑** while 3 are still sending.

To stop a phone (lost phone, staff left), click **Remove** on the admin page.

## What the receiver does with names

| Situation | Result in the inbox |
|---|---|
| New photo | `AWRG101.jpg` |
| Retake on the same phone | the same file is replaced |
| Photo renamed on the phone | new name saved, old file moved to `_replaced\` |
| Photo **deleted** on the phone (wrong category, bad shot) | its file is moved to `_deleted\`, so the inbox count matches the phone |
| Deleted and retaken under the same name | the new photo replaces the old one (no more `(2)` copies) |
| Another phone sends a name already in the inbox | **not** put in the inbox: a copy goes to `_conflicts\`, the phone shows "already sent by Phone X", and the original stays |
| Upload cut off part-way (Wi-Fi drop, phone timed out) | **nothing is saved**; the phone sends it again by itself. This used to make half-grey photos |
| Damaged (half-grey) photos already in the inbox or Prime folder | listed in red at the top of the admin page; re-send them from the phone |
| Name already exists in the Prime folder | saved, flagged **ALREADY IN PRIME FOLDER** |

Nothing is ever deleted: `_deleted`, `_replaced`, `_conflicts` and `_damaged` are ordinary folders
inside the inbox. Deletes are only mirrored for photos taken in the last 48 hours
(`mirror_deletes_hours` in config.json, 0 = off), so clearing old photos off a phone never touches
older files. If a phone suddenly reports most of its recent photos gone (app reinstalled), nothing
is moved and the console says so.

The admin page shows the last 60 photos. Everything is also logged to `received.csv`, which opens in Excel. It is fine to keep it open; uploads keep working and the log catches up once you close it.

## If a phone shows a red PC badge

- Check that **Tailscale is on** (the VPN icon shows) on the phone, and that the PC is awake.
- Check that the receiver window is still open on the PC.
- The phone keeps every photo and retries by itself, so nothing is lost.

## Updating the receiver

Close the receiver window, replace `receiver.py` with the new one (keep your `config.json` and `state.json`),
then start `start-receiver.bat` again. Paired phones keep working, so there's no need to scan again.

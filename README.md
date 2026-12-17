# Site Record

A site photo and video log for iPhone (works on Android and desktop too). Installable from Safari, works offline, and keeps all records on the phone.

## What it records for every photo or video

- Date, time, day and time zone (from the camera, or from the photo's metadata for camera-roll imports)
- GPS position and accuracy, plus a street address (OpenStreetMap)
- Weather for that place and hour: conditions, temperature, feels like, humidity, wind and gusts, rain this hour and rain so far that day (Open-Meteo)
- Talk button right under the photo or video: what you say is written straight into the annotation as you speak, and every field fills in live. For videos, the clip replays (muted) while you talk over it. If live speech isn't available, Talk opens the keyboard so you can use its microphone.
- Filing: category (quality, safety, progress, variation, delay and others), trade, programme activity and safety topic, suggested automatically from what you say or type
- Where on site, priority, status (record, open, closed) and responsible party

## Automatic annotation and review

- Each topic in your annotation becomes a numbered text box with an arrow on the photo. Drag a box or its yellow dot to adjust. Boxes and arrows are drawn onto the exported photo.
- Category and trade (several of each), programme activity, safety topic, status (Record, Open, Ready for inspection, Closed), priority, due date and what it is due for, responsible party and a one-line summary are all filled in automatically. Orange outlines mark suggestions; tap Approve when they look right. Records shows everything still to review, with "Approve all".
- Free mode works offline from your words. With an Anthropic API key (Settings), Claude looks at each photo with your note, points each arrow at the right spot and fills in every field (about 5 to 10 cents per photo).

## Export

Export gives a zip with an Excel file (one row per photo or video, one column per data point, with a thumbnail) and the photos, videos and voice notes in folders by category and trade (or trade, activity, date). Photos get the date, time, address, GPS and weather burnt in, and the untouched originals are included too.

## Install on iPhone

1. Open the app link in Safari.
2. Tap Share, then Add to Home Screen.
3. Open it from the Home Screen. Allow Location, Camera and Microphone when asked.

## Notes

- Data lives in the phone's storage for this app. Use Export or Settings > Back up regularly. Deleting the Home Screen app deletes its data.
- Address and weather need signal. Records captured offline are filled in automatically when signal returns.
- Live transcription uses Apple's speech recognition where iOS allows it. For better accuracy (and transcription of notes recorded offline), add an OpenAI API key in Settings.

Third-party libraries in `vendor/`: ExcelJS (MIT), JSZip (MIT) and the Anthropic TypeScript SDK (MIT).

# Site Record

A site photo and video log for iPhone (works on Android and desktop too). Installable from Safari, works offline, and keeps all records on the phone.

## What it records for every photo or video

- Date, time, day and time zone (from the camera, or from the photo's metadata for camera-roll imports)
- GPS position and accuracy, plus a street address (OpenStreetMap)
- Weather for that place and hour: conditions, temperature, feels like, humidity, wind and gusts, rain this hour and rain so far that day (Open-Meteo)
- Voice notes: the audio is kept and transcribed, plus a typed note
- Filing: category (quality, safety, progress, variation, delay and others), trade, programme activity and safety topic, suggested automatically from what you say or type
- Where on site, priority, status (record, open, closed) and responsible party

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

Third-party libraries in `vendor/`: ExcelJS (MIT) and JSZip (MIT).

# Commute Buddy

Open it and it tells you one thing: **which bus or Bahn to take right now, and whether to wait, walk, walk fast or run.**
Built for Hamburg (HVV), works on iPhone and Mac. No account, no API key, no backend.

## What it does

- Compares every live connection from where you are to a saved destination and picks one.
- Big card: `Leave in 4:10`, `Leave now`, `Walk fast`, `Run!` or, once you are on the street, `No rush — stroll`.
- Follows you by GPS: the advice changes as you get closer to the stop or the bus runs late.
- Lists the other routes with how much later/earlier they arrive, and says "just walk" when that is as fast.
- Picks the direction itself: at home it routes to work, at work it routes home.

## Start

**Mac, to try it:**

```sh
npm start        # then open http://localhost:8080
```

**iPhone:** the app must be served over HTTPS. Enable GitHub Pages for this repo
(Settings → Pages → Deploy from branch), open the Pages URL in Safari, then
Share → **Add to Home Screen**. First launch asks for your home and one destination.

**Proactive:** in the Shortcuts app create an Automation (Time of Day, or Leave → Home),
set it to Run Immediately and add *Open URLs* with the app URL (`?to=Work` forces a destination).
Optional leave-now notifications can be switched on in Settings; they fire while the app is open.

## How it decides

Data comes from [Transitous](https://transitous.org) (free, open data, includes HVV realtime).
For each connection the app takes the walking distance to the first stop and the live departure time:

| Time left vs. your walk | Verdict |
| --- | --- |
| more than 75 s spare | Leave in … / stroll |
| just enough at normal pace | Leave now |
| needs up to 1.3× your pace | Walk fast |
| needs up to 10 km/h | Run |
| faster than that | dropped |

Then it ranks by arrival time, charging 5 min for a sprint, 1.5 min for a fast walk and 2 min per transfer,
so it only tells you to run when running actually gets you there meaningfully earlier.
The logic lives in `logic.js`; run `npm test` to check it.

## Privacy

Places and settings are stored in the browser on your device only. Coordinates are sent to Transitous to look up routes.

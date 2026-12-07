
const express = require("express");
const path = require("path");
const fs = require("fs");
const webpush = require("web-push");
const helmet = require("helmet");
const { rateLimit } = require("express-rate-limit");

const app = express();
const PORT = process.env.PORT || 3000;

const APP_DIR = __dirname;
const PUBLIC_DIR = path.join(APP_DIR, "public");

const DATA_DIR = path.resolve(
  process.env.DATA_DIR ||
  path.join(APP_DIR, "..", "football-zone-private-data")
);

if (
  DATA_DIR === APP_DIR ||
  DATA_DIR.startsWith(APP_DIR + path.sep)
) {
  throw new Error("Private data directory must be outside public files.");
}

const FILE = path.join(DATA_DIR, "subscriptions.json");

const LEAGUES = [
  "eng.1",
  "esp.1",
  "uefa.champions",
  "ita.1",
  "ger.1",
  "fra.1"
];

// Render uses a reverse proxy.
app.set("trust proxy", 1);
app.disable("x-powered-by");

// Security headers.
// CSP is deferred until external advertising resources are audited.
app.use(helmet({
  contentSecurityPolicy: false
}));

// General API rate limit.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 100,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Too many requests. Please try again later."
  }
});

// Extra protection for subscription creation.
const subscribeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 8,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    error: "Too many subscription attempts. Try again later."
  }
});

const unsubscribeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: "draft-8",
  legacyHeaders: false
});

app.use("/api", apiLimiter);

app.use("/api", (req, res, next) => {
  res.setHeader("Cache-Control", "no-store");
  next();
});

// Limit incoming JSON data.
app.use(express.json({
  limit: "10kb",
  strict: true
}));

// Only serve the public directory, never the entire project.
app.use(
  "/public",
  express.static(PUBLIC_DIR, {
    dotfiles: "deny",
    index: false
  })
);

// Private subscription storage.
function getSubscriptions() {
  try {
    const data = JSON.parse(
      fs.readFileSync(FILE, "utf8")
    );

    return Array.isArray(data) ? data : [];
  } catch (error) {
    if (error.code !== "ENOENT") {
      console.error("Subscription storage error.");
    }

    return [];
  }
}

function saveSubscriptions(data) {
  fs.mkdirSync(DATA_DIR, {
    recursive: true,
    mode: 0o700
  });

  const tempFile = FILE + "." + process.pid + ".tmp";

  fs.writeFileSync(
    tempFile,
    JSON.stringify(data, null, 2),
    { mode: 0o600 }
  );

  fs.renameSync(tempFile, FILE);
}

// Validate browser push endpoints.
function validEndpoint(endpoint) {
  if (
    typeof endpoint !== "string" ||
    endpoint.length > 2048
  ) {
    return false;
  }

  try {
    return new URL(endpoint).protocol === "https:";
  } catch {
    return false;
  }
}

const ready = Boolean(
  process.env.VAPID_PUBLIC_KEY &&
  process.env.VAPID_PRIVATE_KEY &&
  process.env.VAPID_SUBJECT
);

if (ready) {
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT,
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

// Public VAPID key endpoint.
app.get("/api/push/public-key", (req, res) => {
  if (!ready) {
    return res.status(503).json({
      error: "Push notifications unavailable"
    });
  }

  res.json({
    publicKey: process.env.VAPID_PUBLIC_KEY
  });
});

// Subscribe endpoint.
app.post(
  "/api/push/subscribe",
  subscribeLimiter,
  (req, res) => {
    if (!ready) {
      return res.status(503).json({
        error: "Push notifications unavailable"
      });
    }

    const sub = req.body;

    if (
      !sub ||
      Array.isArray(sub) ||
      typeof sub !== "object" ||
      !validEndpoint(sub.endpoint) ||
      typeof sub.keys?.p256dh !== "string" ||
      typeof sub.keys?.auth !== "string" ||
      !sub.keys.p256dh ||
      !sub.keys.auth ||
      sub.keys.p256dh.length > 256 ||
      sub.keys.auth.length > 256
    ) {
      return res.status(400).json({
        error: "Invalid subscription"
      });
    }

    try {
      const subscription = {
        endpoint: sub.endpoint,
        keys: {
          p256dh: sub.keys.p256dh,
          auth: sub.keys.auth
        }
      };

      const subscriptions = getSubscriptions().filter(
        item => item.endpoint !== subscription.endpoint
      );

      subscriptions.push(subscription);
      saveSubscriptions(subscriptions);

      res.status(201).json({
        success: true
      });
    } catch {
      res.status(500).json({
        error: "Unable to save subscription"
      });
    }
  }
);

// Unsubscribe endpoint.
app.post(
  "/api/push/unsubscribe",
  unsubscribeLimiter,
  (req, res) => {
    const endpoint = req.body?.endpoint;

    if (!validEndpoint(endpoint)) {
      return res.status(400).json({
        error: "Invalid endpoint"
      });
    }

    try {
      saveSubscriptions(
        getSubscriptions().filter(
          item => item.endpoint !== endpoint
        )
      );

      res.json({
        success: true
      });
    } catch {
      res.status(500).json({
        error: "Unable to remove subscription"
      });
    }
  }
);

let previousScores = new Map();
let checking = false;

async function checkScores() {
  if (!ready || checking) return;

  checking = true;

  try {
    const results = await Promise.allSettled(
      LEAGUES.map(async league => {
        const response = await fetch(
          `https://site.api.espn.com/apis/site/v2/sports/soccer/${league}/scoreboard`
        );

        if (!response.ok) {
          throw Error("Score feed unavailable");
        }

        const data = await response.json();

        return (data.events || [])
          .map(event => {
            const teams =
              event.competitions?.[0]?.competitors || [];

            const home = teams.find(
              team => team.homeAway === "home"
            );

            const away = teams.find(
              team => team.homeAway === "away"
            );

            if (!home || !away) return null;

            return {
              id: league + ":" + event.id,
              home: home.team.displayName,
              away: away.team.displayName,
              score: `${home.score ?? 0}-${away.score ?? 0}`
            };
          })
          .filter(Boolean);
      })
    );

    const current = new Map();
    const changed = [];

    for (const result of results) {
      if (result.status !== "fulfilled") continue;

      for (const match of result.value) {
        current.set(match.id, match.score);

        const old = previousScores.get(match.id);

        if (old !== undefined && old !== match.score) {
          changed.push(match);
        }
      }
    }

    previousScores = current;

    const subscriptions = getSubscriptions();

    for (const match of changed) {
      const payload = JSON.stringify({
        title: "Football Zone Goal Alert",
        body: `${match.home} ${match.score.replace("-", " - ")} ${match.away}`,
        url: "/#fixtures"
      });

      const deliveryResults = await Promise.allSettled(
        subscriptions.map(sub =>
          webpush.sendNotification(
            sub,
            payload,
            { TTL: 3600 }
          )
        )
      );

      const dead = [];

      deliveryResults.forEach((result, index) => {
        if (
          result.status === "rejected" &&
          [404, 410].includes(result.reason?.statusCode)
        ) {
          dead.push(subscriptions[index].endpoint);
        }
      });

      if (dead.length) {
        saveSubscriptions(
          getSubscriptions().filter(
            sub => !dead.includes(sub.endpoint)
          )
        );
      }
    }
  } catch (error) {
    console.error("Score checking error:", error.message);
  } finally {
    checking = false;
  }
}

if (ready) {
  checkScores();
  setInterval(checkScores, 60000);
}

// Main website.
app.get("/", (req, res) => {
  res.sendFile(path.join(APP_DIR, "index.html"));
});

app.get("/index.html", (req, res) => {
  res.sendFile(path.join(APP_DIR, "index.html"));
});

// Custom 404.
app.use((req, res) => {
  res.status(404).json({
    error: "Page not found"
  });
});

// Safe error handler.
app.use((error, req, res, next) => {
  console.error("Server error:", error.message);

  if (res.headersSent) {
    return next(error);
  }

  res.status(500).json({
    error: "Something went wrong"
  });
});

app.listen(PORT, () => {
  console.log("Football Zone running securely on port " + PORT);
});

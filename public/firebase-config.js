// Firebase Web App configuration (public identifiers, not a service-account secret).
window.FIREBASE_CONFIG = {
  "apiKey": "AIzaSyD6HWQVG6IL3eyhRDKX9c2qcjPvn9y_BbM",
  "authDomain": "dasboard-report.firebaseapp.com",
  "projectId": "dasboard-report",
  "storageBucket": "dasboard-report.firebasestorage.app",
  "messagingSenderId": "670710907030",
  "appId": "1:670710907030:web:834a2a29eda89041c802b7"
};

// Cloudflare Worker that starts the Jira sync (worker/, deployed by GitHub Actions).
window.SYNC_ENDPOINT = "https://sprint-dashboard-sync.proeskalampar.workers.dev";
// Who may run the Jira sync (also enforced by the Worker).
window.SYNC_ADMINS = ["blyzhnyk@alliancedigital.tech"];

"use strict";

const SB = (() => {
  const STORE_KEY = "od_lab_session_v1";
  let url = "";
  let anonKey = "";
  let session = null;

  function loadSession() {
    try {
      const raw = localStorage.getItem(STORE_KEY);
      session = raw ? JSON.parse(raw) : null;
    } catch {
      session = null;
    }
  }

  function saveSession(next) {
    session = next || null;
    try {
      if (session) localStorage.setItem(STORE_KEY, JSON.stringify(session));
      else localStorage.removeItem(STORE_KEY);
    } catch { /* ignore storage quota errors */ }
  }

  function isConfigured() {
    return Boolean(url && anonKey);
  }

  function getSession() {
    return session;
  }

  function parseError(data, status) {
    if (data && typeof data === "object") {
      return data.msg || data.message || data.error_description || data.error || data.hint || ("HTTP " + status);
    }
    return "Request failed (HTTP " + status + ")";
  }

  async function init() {
    loadSession();
    const res = await fetch("/api/config", { cache: "no-store" });
    if (!res.ok) throw new Error("Failed to read /api/config.");
    const cfg = await res.json();
    url = (cfg.supabaseUrl || "").replace(/\/+$/, "");
    anonKey = cfg.supabaseAnonKey || "";
    if (!isConfigured()) return { configured: false, session: null };
    if (session?.access_token && session.expires_at) {
      const nowSec = Math.floor(Date.now() / 1000);
      if (session.expires_at - nowSec < 60 && session.refresh_token) {
        try {
          await refresh();
        } catch {
          saveSession(null);
        }
      }
    }
    return { configured: true, session };
  }

  async function authRequest(path, body, token) {
    if (!isConfigured()) throw new Error("Supabase environment variables are not configured.");
    const headers = { "Content-Type": "application/json", apikey: anonKey };
    if (token) headers.Authorization = "Bearer " + token;
    const res = await fetch(url + path, {
      method: "POST",
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) throw new Error(parseError(data, res.status));
    return data;
  }

  async function refresh() {
    if (!session?.refresh_token) throw new Error("No refresh token.");
    const data = await authRequest("/auth/v1/token?grant_type=refresh_token", {
      refresh_token: session.refresh_token
    });
    saveSession(data);
    return data;
  }

  async function signIn(email, password) {
    const data = await authRequest("/auth/v1/token?grant_type=password", { email, password });
    saveSession(data);
    return data;
  }

  async function signUp(email, password, fullName) {
    const data = await authRequest("/auth/v1/signup", {
      email,
      password,
      data: { full_name: fullName }
    });
    if (data && data.access_token) {
      saveSession(data);
      return { session: data, needsConfirmation: false };
    }
    return { session: null, needsConfirmation: true };
  }

  async function signOut() {
    const token = session?.access_token;
    saveSession(null);
    if (token && isConfigured()) {
      try { await authRequest("/auth/v1/logout", {}, token); } catch { /* ignore */ }
    }
  }

  async function rest(path, { method = "GET", body, prefer } = {}, retried = false) {
    if (!isConfigured()) throw new Error("Supabase is not configured.");
    if (!session?.access_token) throw new Error("Please sign in first.");
    const headers = {
      apikey: anonKey,
      Authorization: "Bearer " + session.access_token
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    if (prefer) headers.Prefer = prefer;
    const res = await fetch(url + "/rest/v1/" + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });
    if (res.status === 401 && !retried && session.refresh_token) {
      try {
        await refresh();
        return rest(path, { method, body, prefer }, true);
      } catch {
        saveSession(null);
        throw new Error("Session expired. Please sign in again.");
      }
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) throw new Error(parseError(data, res.status));
    return data;
  }

  return {
    init,
    isConfigured,
    getSession,
    signIn,
    signUp,
    signOut,
    getMyProfile: async () => {
      const uid = session?.user?.id;
      if (!uid) return null;
      const rows = await rest("profiles?id=eq." + encodeURIComponent(uid) + "&select=*");
      return rows?.[0] || null;
    },
    getAllProfiles: () => rest("profiles?select=*&order=created_at.desc"),
    updateProfile: (id, patch) =>
      rest("profiles?id=eq." + encodeURIComponent(id), {
        method: "PATCH", body: patch, prefer: "return=representation"
      }),
    getModelsMetadata: () => rest("models_metadata?select=*&order=id.asc"),
    updateModelMetadata: (id, patch) =>
      rest("models_metadata?id=eq." + encodeURIComponent(id), {
        method: "PATCH", body: patch, prefer: "return=representation"
      }),
    saveDetection: row =>
      rest("detections", { method: "POST", body: row, prefer: "return=representation" })
        .then(r => r?.[0] || row),
    getDetections: (limit = 500) =>
      rest("detections?select=*&order=created_at.desc&limit=" + limit),
    deleteDetection: id =>
      rest("detections?id=eq." + encodeURIComponent(id), { method: "DELETE" }),
    submitFeedback: row =>
      rest("feedback", { method: "POST", body: row, prefer: "return=representation" })
        .then(r => r?.[0] || row),
    getFeedback: () => rest("feedback?select=*&order=created_at.desc&limit=300"),
    updateFeedback: (id, patch) =>
      rest("feedback?id=eq." + encodeURIComponent(id), {
        method: "PATCH", body: patch, prefer: "return=representation"
      }),
    deleteFeedback: id =>
      rest("feedback?id=eq." + encodeURIComponent(id), { method: "DELETE" })
  };
})();

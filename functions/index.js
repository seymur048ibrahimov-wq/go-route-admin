/* Go Route — push bildiriş serveri (Firebase Cloud Functions, 2-ci nəsil)
   1) sendPushQueue   : Admin paneldə "Real mobil push də göndər" seçilən kampaniyalar (pushQueue kolleksiyası)
   2) notifyNewOrder  : Sifariş "searching_courier" statusuna keçəndə ONLINE kuryerlərə push
   5) notifyAdmins* : adminlərə yeni sifariş, qəza, pul çıxarma push-u
   Tokenlər: couriers/{uid}.fcmToken, users/{uid}.fcmToken, restaurants/{id}.fcmToken */

const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const logger = require("firebase-functions/logger");
const { createHash } = require("crypto");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getMessaging } = require("firebase-admin/messaging");

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "europe-west1", maxInstances: 5 });

const COLLECTION = { courier: "couriers", customer: "users", restaurant: "restaurants" };
const APP_LINK = {
  courier: "https://seymur048ibrahimov-wq.github.io/go-route-kuryer/",
  customer: "https://seymur048ibrahimov-wq.github.io/go-route-user/",
  restaurant: "https://seymur048ibrahimov-wq.github.io/go-route-resdoran/",
  admin: "https://seymur048ibrahimov-wq.github.io/go-route-admin/",
  owner: "https://seymur048ibrahimov-wq.github.io/go-route-resdoran-sahib-/"
};
const APP_ICON = {
  courier: "https://seymur048ibrahimov-wq.github.io/go-route-kuryer/icon-192.png",
  customer: "https://seymur048ibrahimov-wq.github.io/go-route-user/icon-192.png",
  restaurant: "https://seymur048ibrahimov-wq.github.io/go-route-resdoran/icon-192.png",
  admin: "https://seymur048ibrahimov-wq.github.io/go-route-admin/icon-192.png"
};

/* Bir kolleksiyadakı (istəyə görə filtrli) bütün tokenləri yığır: [{token, ref, field, array}]
   Hər sənəddə: fcmToken (son cihaz), ownerFcmToken (restoran sahibi), fcmTokens[] (bütün cihazlar) */
async function collectTokens(coll, filterFn) {
  const snap = await db.collection(coll).get();
  const out = [];
  snap.forEach((d) => {
    const v = d.data();
    if (!v || (filterFn && !filterFn(v, d.id))) return;
    ["fcmToken", "ownerFcmToken"].forEach((field) => {
      if (typeof v[field] === "string" && v[field].length > 20) out.push({ token: v[field], ref: d.ref, field });
    });
    if (Array.isArray(v.fcmTokens)) {
      v.fcmTokens.forEach((t) => { if (typeof t === "string" && t.length > 20) out.push({ token: t, ref: d.ref, field: "fcmTokens", array: true }); });
    }
  });
  return out;
}

/* pushTokens: cihaz qeydiyyatları (giriş etməmiş də daxil). role: customer | courier (köhnə qeydlərdə yoxdur = customer) */
async function collectDeviceTokens(roleFilter) {
  const snap = await db.collection("pushTokens").get();
  const out = [];
  snap.forEach((d) => {
    const v = d.data();
    if (!v || typeof v.fcmToken !== "string" || v.fcmToken.length < 20) return;
    if (roleFilter && !roleFilter(v)) return;
    out.push({ token: v.fcmToken, ref: d.ref, field: "fcmToken", doc: true, uid: v.uid || null });
  });
  return out;
}

function uniqueTokens(list) {
  return [...new Map(list.map((t) => [t.token, t])).values()];
}

/* 500-lük partiyalarla göndərir, etibarsız tokenləri bazadan silir. */
async function sendToTokens(list, { title, body, link, tag, icon }) {
  let success = 0, failure = 0;
  const errors = {};
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const res = await getMessaging().sendEachForMulticast({
      tokens: chunk.map((x) => x.token),
      notification: { title, body },
      android: { priority: "high", ttl: 86400000 },
      webpush: {
        notification: {
          icon: icon || APP_ICON.courier,
          badge: icon || APP_ICON.courier,
          tag: tag || "goroute",
          renotify: true,
          requireInteraction: true,
          vibrate: [400, 150, 400]
        },
        headers: { Urgency: "high", TTL: "86400" },
        ...(link ? { fcmOptions: { link } } : {})
      }
    });
    success += res.successCount;
    failure += res.failureCount;
    const cleanups = [];
    res.responses.forEach((r, idx) => {
      const code = r.error && r.error.code;
      if (code) errors[code] = (errors[code] || 0) + 1;
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        const it = chunk[idx];
        if (it.doc) cleanups.push(it.ref.delete().catch(() => null));
        else if (it.array) cleanups.push(it.ref.update({ fcmTokens: FieldValue.arrayRemove(it.token) }).catch(() => null));
        else cleanups.push(it.ref.update({ [it.field || "fcmToken"]: FieldValue.delete() }).catch(() => null));
      }
    });
    await Promise.all(cleanups);
  }
  return { success, failure, errors };
}

/* Native Android kuryer tətbiqinə "data" mesajı (bildiriş bloku YOX): tətbiq bağlı olsa da OrderMessagingService
   işə düşür və sifariş səsini dövrə ilə çalır. ttl qısadır — təklif 60 saniyəlikdir. */
async function sendDataToTokens(list, data, ttlMs) {
  let success = 0, failure = 0;
  for (let i = 0; i < list.length; i += 500) {
    const chunk = list.slice(i, i + 500);
    const res = await getMessaging().sendEachForMulticast({
      tokens: chunk.map((x) => x.token),
      data,
      android: { priority: "high", ttl: ttlMs || 60000 }
    });
    success += res.successCount;
    failure += res.failureCount;
    const cleanups = [];
    res.responses.forEach((r, idx) => {
      const code = r.error && r.error.code;
      if (code === "messaging/registration-token-not-registered" || code === "messaging/invalid-registration-token") {
        const it = chunk[idx];
        cleanups.push(it.ref.update({ fcmToken: FieldValue.delete(), fcmTokens: FieldValue.arrayRemove(it.token) }).catch(() => null));
      }
    });
    await Promise.all(cleanups);
  }
  return { success, failure };
}

/* Bir restoranın işçi və sahib telefonlarına göndərir (hər biri öz tətbiqinə açılır) */
async function sendToRestaurant(snap, msg) {
  const v = snap.exists ? snap.data() : {};
  const targets = [["fcmToken", APP_LINK.restaurant], ["ownerFcmToken", APP_LINK.owner]];
  let sent = 0;
  for (const [field, link] of targets) {
    if (!v[field]) continue;
    const r = await sendToTokens([{ token: v[field], ref: snap.ref, field }], { ...msg, link, icon: APP_ICON.restaurant });
    sent += r.success;
  }
  return sent;
}

/* 1) Admin kampaniyası → push */
exports.sendPushQueue = onDocumentCreated("pushQueue/{id}", async (event) => {
  const snap = event.data;
  if (!snap) return;
  const job = snap.data();
  const audience = job.audience;
  const coll = COLLECTION[audience];
  if (!coll) {
    await snap.ref.update({ status: "failed", error: "naməlum audience: " + audience });
    return;
  }
  try {
    let tokens = await collectTokens(coll);
    /* Hesabı olmayan və ya əlavə cihazlar da (pushTokens) bildiriş alsın */
    if (audience === "customer") tokens = tokens.concat(await collectDeviceTokens((v) => !v.role || v.role === "customer"));
    if (audience === "courier") tokens = tokens.concat(await collectDeviceTokens((v) => v.role === "courier"));
    tokens = uniqueTokens(tokens);
    const r = tokens.length
      ? await sendToTokens(tokens, { title: job.title || "Go Route", body: job.body || "", link: APP_LINK[audience], icon: APP_ICON[audience], tag: "camp-" + (job.campaignId || event.params.id) })
      : { success: 0, failure: 0, errors: {} };
    const status = tokens.length === 0 ? "no_tokens" : (r.success === 0 ? "failed" : (r.failure > 0 ? "partial" : "sent"));
    const errText = Object.keys(r.errors || {}).map((k) => k.replace("messaging/", "") + "×" + r.errors[k]).join(", ");
    await snap.ref.update({ status, successCount: r.success, failureCount: r.failure, tokenCount: tokens.length, errors: errText, processedAt: FieldValue.serverTimestamp() });
    if (job.campaignId) {
      await db.collection("campaigns").doc(job.campaignId).set({ pushStatus: status, pushSuccess: r.success, pushFailed: r.failure, pushTokenCount: tokens.length, pushError: errText || null }, { merge: true });
    }
    logger.info("pushQueue", event.params.id, audience, r);
  } catch (e) {
    logger.error("pushQueue xətası", e);
    await snap.ref.update({ status: "failed", error: String(e && e.message || e) });
    if (job.campaignId) await db.collection("campaigns").doc(job.campaignId).set({ pushStatus: "failed", pushError: String(e && (e.code || e.message) || e).slice(0, 120) }, { merge: true });
  }
});

/* 2) Yeni sifariş (və ya təkrar axtarış) → ONLINE kuryerlərə push */
exports.notifyNewOrder = onDocumentWritten("orders/{id}", async (event) => {
  const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  if (!after || after.status !== "searching_courier" || after.courierId) return;
  const isNewSearch = !before || before.status !== "searching_courier" || before.searchStartedAt !== after.searchStartedAt;
  if (!isNewSearch) return;

  const onlineOk = (c) => c.status === "online" && c.isAvailable !== false && c.isBlocked !== true;
  const onlineIds = new Set();
  const nativeIds = new Set();
  const nativeTokens = [];
  (await db.collection("couriers").get()).forEach((d) => {
    const c = d.data() || {};
    if (!onlineOk(c)) return;
    onlineIds.add(d.id);
    /* Native Android tətbiqi: sifariş "data" mesajı ilə gedir (bağlı tətbiqdə də dövrə ilə çalan səs) */
    if (c.nativeApp === true && typeof c.fcmToken === "string" && c.fcmToken.length > 20) {
      nativeIds.add(d.id);
      nativeTokens.push({ token: c.fcmToken, ref: d.ref });
    }
  });
  let tokens = await collectTokens("couriers", (c, id) => onlineOk(c) && !nativeIds.has(id));
  /* Kuryerin bütün cihazları (pushTokens) də — yalnız ONLINE olanlar (native olanlar ayrıca göndərilir) */
  tokens = uniqueTokens(tokens.concat(await collectDeviceTokens((v) => v.role === "courier" && v.uid && onlineIds.has(v.uid) && !nativeIds.has(v.uid))));
  if (nativeTokens.length) {
    const nr = await sendDataToTokens(nativeTokens, {
      type: "new_order",
      orderId: String(event.params.id),
      restaurantName: String(after.restaurantName || ""),
      body: after.restaurantName ? ("📍 " + after.restaurantName) : "Yaxınlıqda yeni çatdırılma var"
    }, 60000);
    logger.info("native yeni sifariş", event.params.id, nr);
  }
  if (!tokens.length) { logger.info("ONLINE (veb) kuryer tokeni yoxdur", event.params.id); return; }

  const where = after.restaurantName ? ("📍 " + after.restaurantName) : "Yaxınlıqda yeni çatdırılma var";
  const r = await sendToTokens(tokens, {
    title: "🔔 Yeni sifariş!",
    body: where + " — qəbul etmək üçün toxunun",
    link: APP_LINK.courier,
    tag: "order-" + event.params.id
  });
  logger.info("yeni sifariş push", event.params.id, r);
});

/* 2b) Sifariş artıq "axtarılmır" (kimsə qəbul etdi / ləğv / vaxt bitdi) → bütün native kuryerlərdə
   sifariş səsi və bildirişi kəsilsin. Kuryer imtina edəndə isə yalnız onun öz telefonunda kəsilir (serverə toxunmur). */
exports.notifyOrderClosed = onDocumentWritten("orders/{id}", async (event) => {
  const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  if (!before || before.status !== "searching_courier" || before.courierId) return;
  if (after && after.status === "searching_courier" && !after.courierId) return;
  const targets = [];
  (await db.collection("couriers").get()).forEach((d) => {
    const c = d.data() || {};
    if (c.nativeApp === true && typeof c.fcmToken === "string" && c.fcmToken.length > 20) targets.push({ token: c.fcmToken, ref: d.ref });
  });
  if (!targets.length) return;
  const r = await sendDataToTokens(targets, { type: "order_closed", orderId: String(event.params.id) }, 60000);
  logger.info("native sifariş bağlandı", event.params.id, r);
});

/* 3) Yeni sifariş → həmin RESTORANIN telefonuna push (tətbiq bağlı olsa belə) */
exports.notifyRestaurantNewOrder = onDocumentCreated("orders/{id}", async (event) => {
  const o = event.data && event.data.data();
  if (!o || !o.restaurantId || o.status !== "preparing" || o.restaurantAccepted === true) return;
  const r = await db.collection("restaurants").doc(String(o.restaurantId)).get();
  const items = Array.isArray(o.items) ? o.items : [];
  const count = items.reduce((s, i) => s + (parseFloat(i.qty || i.quantity || 1) || 1), 0);
  const total = items.reduce((s, i) => s + (parseFloat(i.price) || 0) * (parseFloat(i.qty || i.quantity || 1) || 1), 0);
  const sent = await sendToRestaurant(r, {
    title: "🛎️ Yeni sifariş!",
    body: (count ? count + " məhsul · " : "") + total.toFixed(2) + " AZN — qəbul etmək üçün toxunun",
    tag: "order-" + event.params.id
  });
  logger.info("restorana sifariş push", event.params.id, sent);
});

/* 4) Admin bir restorana mesaj göndərəndə → həmin restoranın telefonuna push */
exports.notifyRestaurantMessage = onDocumentCreated("notifications/{id}", async (event) => {
  const n = event.data && event.data.data();
  if (!n || !n.restaurantId || n.audience !== "restaurant") return;
  const r = await db.collection("restaurants").doc(String(n.restaurantId)).get();
  await sendToRestaurant(r, { title: n.title || "Go Route", body: n.body || "", tag: "msg-" + event.params.id });
});

/* 5) ADMİNLƏRƏ push: yeni sifariş, qəza / kuryer tapılmadı, pul çıxarma sorğusu
   Tokenlər: admins/{uid}.fcmToken. Hər admin öz panelində (Parametrlər → Tətbiq və bildirişlər) hansı növü istədiyini seçir. */
async function notifyAdmins(flag, msg) {
  const tokens = await collectTokens("admins", (a) => a.active !== false && a[flag] !== false);
  if (!tokens.length) return;
  const r = await sendToTokens(tokens, { ...msg, link: APP_LINK.admin, icon: APP_ICON.admin });
  logger.info("admin push", flag, r);
}
exports.notifyAdminsOrders = onDocumentWritten("orders/{id}", async (event) => {
  const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  if (!after) return;
  const id = event.params.id, short = "#" + id.slice(0, 5).toUpperCase();
  if (!before) {
    const total = parseFloat(after.totalAmount || after.price || 0) || 0;
    await notifyAdmins("pushOrders", { title: "🆕 Yeni sifariş " + short, body: (after.restaurantName || "Restoran") + " · " + total.toFixed(2) + " AZN" + (after.customerName ? " · " + after.customerName : ""), tag: "adm-order-" + id });
    return;
  }
  if (after.status === before.status) return;
  if (after.status === "courier_accident") {
    await notifyAdmins("pushAlerts", { title: "🚨 Kuryer qəza edib " + short, body: (after.restaurantName || "") + " — yeni kuryer təyin edin", tag: "adm-acc-" + id });
  } else if (after.status === "courier_not_found") {
    await notifyAdmins("pushAlerts", { title: "⚠️ Kuryer tapılmadı " + short, body: (after.restaurantName || "") + " — sifarişə baxın", tag: "adm-ncf-" + id });
  }
});
exports.notifyAdminsWithdrawal = onDocumentCreated("withdrawals/{id}", async (event) => {
  const w = event.data && event.data.data();
  if (!w || (w.status && w.status !== "pending")) return;
  const isC = w.type === "courier" || !!w.courierId;
  const amt = (parseFloat(w.amount) || 0).toFixed(2);
  await notifyAdmins("pushWithdrawals", { title: "💸 " + (isC ? "Kuryer" : "Restoran") + " pul çıxarma sorğusu", body: (w.courierName || w.restaurantName || w.name || "") + " · " + amt + " AZN", tag: "adm-wd-" + event.params.id });
});

/* 6) MÜŞTƏRİYƏ push: sifarişin statusu dəyişəndə (tətbiq bağlı olsa belə) */
exports.notifyCustomerOrderStatus = onDocumentWritten("orders/{id}", async (event) => {
  const before = event.data && event.data.before && event.data.before.exists ? event.data.before.data() : null;
  const after = event.data && event.data.after && event.data.after.exists ? event.data.after.data() : null;
  if (!before || !after || !after.userId) return;

  let msg = null;
  if (after.status !== before.status) {
    const texts = {
      courier_accepted: ["🛵 Kuryer tapıldı", "Kuryer sifarişinizi qəbul etdi."],
      collected: ["🛍️ Sifarişiniz yoldadır", "Kuryer sifarişi götürdü və sizə gəlir."],
      delivered: ["🏁 Sifariş çatdırıldı", "Nuş olsun!"],
      cancelled: ["❌ Sifariş ləğv edildi", after.cancelReason || "Sifarişiniz ləğv edildi."]
    };
    /* müştəri özü ləğv edəndə cancelReason yazılmır: ona bildiriş getmir */
    if (after.status !== "cancelled" || after.cancelReason) msg = texts[after.status] || null;
  } else if (after.status === "preparing" && after.restaurantAccepted === true && before.restaurantAccepted !== true) {
    msg = ["👨‍🍳 Sifariş qəbul edildi", (after.restaurantName || "Restoran") + " sifarişinizi hazırlayır."];
  }
  if (!msg) return;

  const u = await db.collection("users").doc(String(after.userId)).get();
  const ud = u.exists ? u.data() : {};
  let list = [];
  if (typeof ud.fcmToken === "string" && ud.fcmToken.length > 20) list.push({ token: ud.fcmToken, ref: u.ref, field: "fcmToken" });
  if (Array.isArray(ud.fcmTokens)) ud.fcmTokens.forEach((t) => { if (typeof t === "string" && t.length > 20) list.push({ token: t, ref: u.ref, field: "fcmTokens", array: true }); });
  list = list.concat(await collectDeviceTokens((v) => v.uid === String(after.userId)));
  list = uniqueTokens(list);
  if (!list.length) return;
  const r = await sendToTokens(list, {
    title: msg[0], body: msg[1], link: APP_LINK.customer, icon: APP_ICON.customer, tag: "status-" + event.params.id
  });
  logger.info("müştəriyə status push", event.params.id, after.status, r.success);
});

/* 7) Cihaz qeydiyyatı: giriş etməmiş istifadəçi də bildiriş alsın */
exports.registerPush = onCall(async (req) => {
  const token = req.data && req.data.token;
  if (typeof token !== "string" || token.length < 20 || token.length > 4096) throw new HttpsError("invalid-argument", "token");
  const role = req.data && req.data.role === "courier" ? "courier" : "customer";
  const id = createHash("sha256").update(token).digest("hex");
  const doc = { fcmToken: token, role, updatedAt: FieldValue.serverTimestamp() };
  /* Çıxışdan sonra köhnə istifadəçinin bildirişləri bu cihaza getməsin */
  doc.uid = req.auth && req.auth.uid ? req.auth.uid : FieldValue.delete();
  await db.collection("pushTokens").doc(id).set(doc, { merge: true });
  return { ok: true };
});

/* Komissiya dərəcəsini sifarişə server yazır: sonradan dəyişsə köhnə hesablar dəyişmir, müştəri də saxtalaşdıra bilmir */
exports.stampCommissionRate = onDocumentCreated("orders/{id}", async (event) => {
  const order = event.data && event.data.data();
  if (!order || !order.restaurantId) return;
  const r = await db.collection("restaurants").doc(String(order.restaurantId)).get();
  const rate = r.exists && r.get("commission") != null ? Number(r.get("commission")) || 0 : null;
  if (rate !== null) await event.data.ref.update({ commissionRate: rate });
});

/* Dost dəvəti bonusu: dəvət olunanın ilk sifarişi çatdırılanda dəvət edənə 3 AZN-lik şəxsi kupon */
const REFERRAL_BONUS_AZN = 3;
exports.rewardReferral = onDocumentWritten("orders/{id}", async (event) => {
  const before = event.data && event.data.before && event.data.before.data();
  const after = event.data && event.data.after && event.data.after.data();
  if (!after || after.status !== "delivered" || (before && before.status === "delivered")) return;
  const uid = String(after.userId || "");
  if (!uid) return;
  const userRef = db.collection("users").doc(uid);
  const me = (await userRef.get()).data();
  if (!me || !me.referredBy || me.referralRewardedAt) return;
  const code = String(me.referredBy).trim().toUpperCase();
  const found = await db.collection("users").where("inviteCode", "==", code).limit(1).get();
  let inviterId = found.empty ? null : found.docs[0].id;
  if (!inviterId) {
    /* Google/Apple ilə qeydiyyatda inviteCode yazılmır: kod uid-dən yaranır */
    const all = await db.collection("users").select().get();
    const hit = all.docs.find((d) => "BG" + d.id.slice(0, 6).toUpperCase() === code);
    inviterId = hit ? hit.id : null;
  }
  if (!inviterId || inviterId === uid) return;
  await db.runTransaction(async (t) => {
    const fresh = await t.get(userRef);
    if (fresh.get("referralRewardedAt")) return;
    const promoRef = db.collection("promoCodes").doc("REF_" + uid);
    t.set(promoRef, {
      code: "DOST" + createHash("sha256").update(uid + Date.now()).digest("hex").slice(0, 6).toUpperCase(),
      discountType: "fixed", discountValue: REFERRAL_BONUS_AZN, minOrderAmount: 0, maxUses: 1, usedCount: 0,
      expiryDate: new Date(Date.now() + 90 * 86400000).toISOString().slice(0, 10),
      active: true, ownerId: inviterId, createdAt: Date.now()
    });
    t.update(userRef, { referralRewardedAt: FieldValue.serverTimestamp() });
  });
});

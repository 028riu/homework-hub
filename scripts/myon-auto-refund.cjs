const admin = require("firebase-admin");

const rawCredentials = process.env.MYON_FIREBASE_SERVICE_ACCOUNT_JSON;
if (!rawCredentials) {
  throw new Error("Missing MYON_FIREBASE_SERVICE_ACCOUNT_JSON GitHub Actions secret.");
}

const serviceAccount = JSON.parse(rawCredentials);
admin.initializeApp({ credential: admin.credential.cert(serviceAccount) });
const db = admin.firestore();

function vietnamDateKey() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

async function refundOne(snapshot, today) {
  const bookingRef = snapshot.ref;
  const booking = snapshot.data();
  const dayRef = db.collection("myon_day_counts").doc(`${booking.dateKey}_${booking.type}`);
  const userDayRef = db.collection("myon_user_day_counts").doc(`${booking.uid}_${booking.dateKey}`);
  const weekRef = db.collection("myon_week_counts").doc(`${booking.uid}_${booking.weekKey}`);
  const notificationRef = db.collection("myon_notifications")
    .doc(booking.uid).collection("items").doc();

  return db.runTransaction(async tx => {
    const currentSnap = await tx.get(bookingRef);
    if (!currentSnap.exists) return false;
    const current = currentSnap.data();

    // Sau 00:00 giờ Việt Nam, hoàn trả mọi yêu cầu của ngày trước đó
    // nếu Admin chưa chuyển sang "reading" hoặc xác nhận "done".
    // Giao dịch có tính lặp an toàn: "refunded" không bao giờ bị hoàn lần hai.
    if (
      !current.dateKey ||
      current.dateKey >= today ||
      ["reading", "done", "refunded"].includes(current.status)
    ) return false;

    // Bill thủ công không chiếm suất thì không được trừ bộ đếm của lịch thật.
    const occupiesSlot = current.occupiesSlot !== false;
    const daySnap = occupiesSlot ? await tx.get(dayRef) : null;
    const userDaySnap = occupiesSlot ? await tx.get(userDayRef) : null;
    const weekSnap = current.type === "free" ? await tx.get(weekRef) : null;

    const paymentStatus = current.type === "paid"
      ? (current.paymentStatus === "received" ? "refund_due" : "not_required")
      : "not_required";

    tx.update(bookingRef, {
      status: "refunded",
      paymentStatus,
      updatedAt: admin.firestore.FieldValue.serverTimestamp(),
      updatedBy: "MYON auto-refund"
    });

    if (userDaySnap && userDaySnap.exists) tx.delete(userDayRef);
    if (daySnap && daySnap.exists) {
      tx.set(dayRef, {
        count: Math.max(0, Number(daySnap.data().count || 0) - 1),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }
    if (weekSnap && weekSnap.exists) {
      tx.set(weekRef, {
        count: Math.max(0, Number(weekSnap.data().count || 0) - 1),
        updatedAt: admin.firestore.FieldValue.serverTimestamp()
      }, { merge: true });
    }

    tx.set(notificationRef, {
      title: "Lịch MYON đã tự động hoàn trả",
      message: `Yêu cầu MYON ngày ${current.dateKey} (${current.vsCode || ""}) chưa được Admin bắt đầu trước khi hết ngày nên đã được hoàn trả. Lượt đặt đã được khôi phục nếu là yêu cầu miễn phí.`,
      createdAt: admin.firestore.FieldValue.serverTimestamp(),
      read: false
    });
    return true;
  });
}

async function main() {
  const today = vietnamDateKey();
  // Đọc toàn bộ để không bỏ sót trạng thái cũ/khác "queued".
  // refundOne kiểm tra lại trạng thái bên trong transaction để tránh race condition.
  const all = await db.collection("myon_bookings").get();
  let refunded = 0;
  for (const snapshot of all.docs) {
    const data = snapshot.data();
    if (
      !data.dateKey ||
      data.dateKey >= today ||
      ["reading", "done", "refunded"].includes(data.status)
    ) continue;
    if (await refundOne(snapshot, today)) refunded += 1;
  }
  console.log(`MYON auto-refund completed for ${today} (Asia/Ho_Chi_Minh): ${refunded} booking(s) refunded.`);
}

main().catch(error => {
  console.error("MYON auto-refund failed:", error);
  process.exitCode = 1;
});

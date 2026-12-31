
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { defineSecret } = require("firebase-functions/params");
const admin = require("firebase-admin");

if (!admin.getApps().length) {
  admin.initializeApp();
}

const {
  getFirestore,
  Timestamp,
  FieldValue,
} = require("firebase-admin/firestore");

const db = getFirestore();

// Set with:
// firebase functions:secrets:set DAILY_API_KEY
const dailyApiKey = defineSecret("DAILY_API_KEY");

const CONSULTATION_MINUTES = 15;
const MAX_AVAILABILITY_HOURS = 12;

function validateDocumentId(value, fieldName) {
  if (
    typeof value !== "string" ||
    value.trim() !== value ||
    value.length === 0 ||
    value.includes("/")
  ) {
    throw new HttpsError(
      "invalid-argument",
      `${fieldName} must be a valid document ID.`
    );
  }
}

function validateBookAppointmentData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpsError(
      "invalid-argument",
      "doctorId and slotId are required."
    );
  }

  const allowedKeys = new Set(["doctorId", "slotId"]);
  const unexpectedKeys = Object.keys(data).filter(
    (key) => !allowedKeys.has(key)
  );

  if (unexpectedKeys.length > 0) {
    throw new HttpsError(
      "invalid-argument",
      "Only doctorId and slotId may be provided."
    );
  }

  validateDocumentId(data.doctorId, "doctorId");
  validateDocumentId(data.slotId, "slotId");
}

function validateAvailabilityData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new HttpsError(
      "invalid-argument",
      "date, startTime and endTime are required."
    );
  }

  const allowedKeys = new Set(["date", "startTime", "endTime"]);

  const unexpectedKeys = Object.keys(data).filter(
    (key) => !allowedKeys.has(key)
  );

  if (unexpectedKeys.length > 0) {
    throw new HttpsError(
      "invalid-argument",
      "Only date, startTime and endTime may be provided."
    );
  }

  if (
    typeof data.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(data.date)
  ) {
    throw new HttpsError(
      "invalid-argument",
      "date must use YYYY-MM-DD format."
    );
  }

  if (
    typeof data.startTime !== "string" ||
    !/^\d{2}:\d{2}$/.test(data.startTime)
  ) {
    throw new HttpsError(
      "invalid-argument",
      "startTime must use HH:MM format."
    );
  }

  if (
    typeof data.endTime !== "string" ||
    !/^\d{2}:\d{2}$/.test(data.endTime)
  ) {
    throw new HttpsError(
      "invalid-argument",
      "endTime must use HH:MM format."
    );
  }

  const [startHour, startMinute] = data.startTime.split(":").map(Number);
  const [endHour, endMinute] = data.endTime.split(":").map(Number);

  if (
    startHour > 23 ||
    endHour > 23 ||
    startMinute > 59 ||
    endMinute > 59
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Invalid start or end time."
    );
  }

  if (startMinute % 15 !== 0 || endMinute % 15 !== 0) {
    throw new HttpsError(
      "invalid-argument",
      "Availability times must be in 15-minute increments."
    );
  }
}

function requireFirestoreTimestamp(value, fieldName) {
  if (!value || typeof value.toMillis !== "function") {
    throw new HttpsError(
      "failed-precondition",
      `${fieldName} must be a Firestore Timestamp.`
    );
  }

  return value;
}

function createDateTimeFromParts(dateString, timeString) {
  const [year, month, day] = dateString.split("-").map(Number);
  const [hour, minute] = timeString.split(":").map(Number);

  const date = new Date(
    year,
    month - 1,
    day,
    hour,
    minute,
    0,
    0
  );

  // Prevent JavaScript from silently normalising invalid dates such as
  // February 31.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day ||
    date.getHours() !== hour ||
    date.getMinutes() !== minute
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Invalid calendar date."
    );
  }

  return date;
}

async function createDoctorAvailability(request) {
  if (!request.auth) {
    throw new HttpsError(
      "unauthenticated",
      "Must be signed in."
    );
  }

  validateAvailabilityData(request.data);

  const doctorId = request.auth.uid;
  const { date, startTime, endTime } = request.data;

  const doctorRef = db.collection("doctors").doc(doctorId);
  const doctorUserRef = db.collection("users").doc(doctorId);
  const [doctorSnap, doctorUserSnap] = await Promise.all([
    doctorRef.get(),
    doctorUserRef.get(),
  ]);

  if (!doctorSnap.exists || !doctorUserSnap.exists) {
    throw new HttpsError(
      "not-found",
      "Doctor profile not found."
    );
  }

  const doctor = doctorSnap.data();
  const doctorUser = doctorUserSnap.data();

  if (doctorUser.role !== "doctor") {
    throw new HttpsError(
      "permission-denied",
      "Only doctor accounts can create availability."
    );
  }

  if (doctor.verified !== true || doctorUser.verified !== true) {
    throw new HttpsError(
      "failed-precondition",
      "Your doctor account must be verified before you can add availability."
    );
  }

  const startDate = createDateTimeFromParts(date, startTime);
  const endDate = createDateTimeFromParts(date, endTime);

  const durationMinutes =
    (endDate.getTime() - startDate.getTime()) / (60 * 1000);

  if (durationMinutes <= 0) {
    throw new HttpsError(
      "invalid-argument",
      "End time must be after start time."
    );
  }

  if (durationMinutes < CONSULTATION_MINUTES) {
    throw new HttpsError(
      "invalid-argument",
      `Availability must be at least ${CONSULTATION_MINUTES} minutes.`
    );
  }

  if (durationMinutes > MAX_AVAILABILITY_HOURS * 60) {
    throw new HttpsError(
      "invalid-argument",
      `A single availability period cannot exceed ${MAX_AVAILABILITY_HOURS} hours.`
    );
  }

  if (startDate.getTime() <= Date.now()) {
    throw new HttpsError(
      "failed-precondition",
      "Availability must start in the future."
    );
  }

  if (
    startDate.getMinutes() % CONSULTATION_MINUTES !== 0 ||
    endDate.getMinutes() % CONSULTATION_MINUTES !== 0
  ) {
    throw new HttpsError(
      "invalid-argument",
      "Start and end times must be in 15-minute increments."
    );
  }

  const slotsRef = doctorRef.collection("slots");

  const existingSnap = await slotsRef
    .where("startTime", ">=", Timestamp.fromDate(startDate))
    .where("startTime", "<", Timestamp.fromDate(endDate))
    .get();

  const existingByMillis = new Map();

  for (const slotDoc of existingSnap.docs) {
    const slot = slotDoc.data();

    if (!slot.startTime) {
      continue;
    }

    existingByMillis.set(slot.startTime.toMillis(), {
      id: slotDoc.id,
      ...slot,
    });
  }

  const batch = db.batch();

  let created = 0;
  let skipped = 0;

  for (
    let cursor = startDate.getTime();
    cursor < endDate.getTime();
    cursor += CONSULTATION_MINUTES * 60 * 1000
  ) {
    const slotStart = new Date(cursor);
    const slotEnd = new Date(
      cursor + CONSULTATION_MINUTES * 60 * 1000
    );

    const existing = existingByMillis.get(cursor);

    if (existing) {
      // Never modify an existing slot here. In particular, never touch
      // a slot that has already been booked.
      skipped++;
      continue;
    }

    const slotRef = slotsRef.doc();

    batch.set(slotRef, {
      startTime: Timestamp.fromDate(slotStart),
      endTime: Timestamp.fromDate(slotEnd),
      booked: false,
      createdAt: FieldValue.serverTimestamp(),
      createdBy: doctorId,
    });

    created++;
  }

  if (created > 0) {
    await batch.commit();
  }

  return {
    created,
    skipped,
    date,
    startTime,
    endTime,
    consultationMinutes: CONSULTATION_MINUTES,
  };
}

exports.setDoctorAvailability = onCall(async (request) => {
  return createDoctorAvailability(request);
});

async function createDailyRoomForStartTime(startTime) {
  const expSeconds =
    Math.floor(startTime.toMillis() / 1000) + 60 * 60;

  const response = await fetch(
    "https://api.daily.co/v1/rooms",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${dailyApiKey.value()}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        privacy: "private",
        properties: {
          exp: expSeconds,
          enable_chat: true,
          max_participants: 2,
        },
      }),
    }
  );

  if (!response.ok) {
    const errText = await response.text();
    console.error(
      "Daily room creation failed:",
      errText
    );

    throw new HttpsError(
      "internal",
      "Could not create the video room. Please try again."
    );
  }

  const room = await response.json();

  if (!room.url || typeof room.url !== "string") {
    console.error(
      "Daily room creation returned no URL:",
      room
    );

    throw new HttpsError(
      "internal",
      "Could not create the video room. Please try again."
    );
  }

  if (!room.name || typeof room.name !== "string") {
    throw new HttpsError(
      "internal",
      "Video room was created without a valid room name."
    );
  }

  return { url: room.url, name: room.name };
}

exports.bookAppointment = onCall(
  { secrets: [dailyApiKey] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError(
        "unauthenticated",
        "Must be signed in."
      );
    }

    validateBookAppointmentData(request.data);

    const { doctorId, slotId } = request.data;
    const patientId = request.auth.uid;

    const patientRef = db
      .collection("users")
      .doc(patientId);

    const doctorRef = db
      .collection("doctors")
      .doc(doctorId);

    const slotRef = doctorRef
      .collection("slots")
      .doc(slotId);

    const [
      patientSnap,
      doctorSnap,
      slotSnap,
    ] = await Promise.all([
      patientRef.get(),
      doctorRef.get(),
      slotRef.get(),
    ]);

    if (
      !patientSnap.exists ||
      patientSnap.data().role !== "patient"
    ) {
      throw new HttpsError(
        "permission-denied",
        "Only patients can book appointments."
      );
    }

    if (!doctorSnap.exists) {
      throw new HttpsError(
        "not-found",
        "Doctor not found."
      );
    }

    const doctor = doctorSnap.data();

    if (doctor.verified !== true) {
      throw new HttpsError(
        "failed-precondition",
        "Doctor is not available for booking."
      );
    }

    if (!slotSnap.exists) {
      throw new HttpsError(
        "not-found",
        "Slot not found."
      );
    }

    const slot = slotSnap.data();

    if (slot.booked === true) {
      throw new HttpsError(
        "already-exists",
        "That slot has already been booked."
      );
    }

    const startTime = requireFirestoreTimestamp(
      slot.startTime,
      "slot.startTime"
    );

    const startTimeMillis = startTime.toMillis();

    if (startTimeMillis <= Date.now()) {
      throw new HttpsError(
        "failed-precondition",
        "Cannot book a slot in the past."
      );
    }

    const dailyRoom =
      await createDailyRoomForStartTime(startTime);

    const appointmentRef =
      db.collection("appointments").doc();

    const patient = patientSnap.data();

    const patientName =
      `${patient.firstName || ""} ${patient.lastName || ""}`.trim();

    const doctorName =
      typeof doctor.name === "string"
        ? doctor.name
        : "";

    await db.runTransaction(async (transaction) => {
      const freshSlotSnap =
        await transaction.get(slotRef);

      if (!freshSlotSnap.exists) {
        throw new HttpsError(
          "not-found",
          "Slot not found."
        );
      }

      const freshSlot =
        freshSlotSnap.data();

      if (freshSlot.booked === true) {
        throw new HttpsError(
          "already-exists",
          "That slot has already been booked."
        );
      }

      const freshStartTime =
        requireFirestoreTimestamp(
          freshSlot.startTime,
          "slot.startTime"
        );

      if (
        freshStartTime.toMillis() !==
        startTimeMillis
      ) {
        throw new HttpsError(
          "aborted",
          "Slot changed while booking. Please try again."
        );
      }

      if (
        freshStartTime.toMillis() <=
        Date.now()
      ) {
        throw new HttpsError(
          "failed-precondition",
          "Cannot book a slot in the past."
        );
      }

      transaction.update(slotRef, {
        booked: true,
      });

      transaction.set(appointmentRef, {
        doctorId,
        doctorName,
        patientId,
        patientName,
        slotId,
        startTime: freshStartTime,
        status: "booked",
        roomUrl: dailyRoom.url,
        roomName: dailyRoom.name,
        createdAt:
          FieldValue.serverTimestamp(),
      });
    });

    return {
      appointmentId: appointmentRef.id,
      doctorName,
      startTimeMillis,
    };
  }
);

// Issue a short-lived Daily meeting token only to the patient or doctor
// recorded on the appointment. The room URL alone is not sufficient to join.
exports.createAppointmentMeetingToken = onCall(
  { secrets: [dailyApiKey] },
  async (request) => {
    if (!request.auth) {
      throw new HttpsError("unauthenticated", "Must be signed in.");
    }

    const appointmentId = request.data?.appointmentId;
    validateDocumentId(appointmentId, "appointmentId");

    const appointmentSnap = await db
      .collection("appointments")
      .doc(appointmentId)
      .get();

    if (!appointmentSnap.exists) {
      throw new HttpsError("not-found", "Appointment not found.");
    }

    const appointment = appointmentSnap.data();
    const uid = request.auth.uid;
    const isPatient = appointment.patientId === uid;
    const isDoctor = appointment.doctorId === uid;

    if (!isPatient && !isDoctor) {
      throw new HttpsError(
        "permission-denied",
        "You are not a participant in this appointment."
      );
    }

    if (!appointment.roomName || !appointment.roomUrl) {
      throw new HttpsError(
        "failed-precondition",
        "This appointment does not have a secured video room. Please contact support."
      );
    }

    const startTime = requireFirestoreTimestamp(
      appointment.startTime,
      "appointment.startTime"
    );
    const nowSeconds = Math.floor(Date.now() / 1000);
    const startSeconds = Math.floor(startTime.toMillis() / 1000);
    const roomExpiry = startSeconds + 60 * 60;

    if (nowSeconds < startSeconds - 15 * 60 || nowSeconds >= roomExpiry) {
      throw new HttpsError(
        "failed-precondition",
        "The consultation room is available from 15 minutes before the appointment until one hour after its scheduled start."
      );
    }

    const displayName = isPatient
      ? (appointment.patientName || "Patient")
      : (appointment.doctorName || "Doctor");

    const tokenResponse = await fetch(
      "https://api.daily.co/v1/meeting-tokens",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${dailyApiKey.value()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          properties: {
            room_name: appointment.roomName,
            user_id: uid,
            user_name: displayName,
            exp: roomExpiry,
            eject_at_token_exp: true,
            is_owner: false,
          },
        }),
      }
    );

    if (!tokenResponse.ok) {
      const errText = await tokenResponse.text();
      console.error("Daily meeting token creation failed:", errText);
      throw new HttpsError(
        "internal",
        "Could not authorize entry to the video room. Please try again."
      );
    }

    const tokenData = await tokenResponse.json();
    if (!tokenData.token) {
      throw new HttpsError(
        "internal",
        "Daily did not return a valid meeting token."
      );
    }

    return {
      roomUrl: appointment.roomUrl,
      token: tokenData.token,
    };
  }
);


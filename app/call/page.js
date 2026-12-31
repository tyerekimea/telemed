"use client";

import { useEffect, useRef, useState, Suspense } from "react";
import { useSearchParams, useRouter } from "next/navigation";
import { doc, getDoc } from "firebase/firestore";
import { httpsCallable } from "firebase/functions";
import { db, functions } from "../../lib/firebase";
import { useAuth } from "../../lib/useAuth";

function CallPageInner() {
  const { user, loading } = useAuth();
  const router = useRouter();
  const searchParams = useSearchParams();
  const appointmentId = searchParams.get("appointmentId");
  const mode = searchParams.get("mode") === "voice" ? "voice" : "video";
  const callFrameRef = useRef(null);
  const containerRef = useRef(null);
  const [appointment, setAppointment] = useState(null);
  const [error, setError] = useState("");
  const [loadingRoom, setLoadingRoom] = useState(true);

  useEffect(() => {
    if (loading) return;
    if (!user) router.push("/login");
  }, [user, loading, router]);

  useEffect(() => {
    if (!user || !appointmentId) {
      if (!appointmentId) setLoadingRoom(false);
      return;
    }

    let cancelled = false;

    async function loadAppointmentAndToken() {
      setLoadingRoom(true);
      setError("");

      try {
        // Firestore rules allow this read only to the patient or doctor
        // assigned to this appointment.
        const snap = await getDoc(doc(db, "appointments", appointmentId));

        if (!snap.exists()) {
          throw new Error("Appointment not found.");
        }

        // The callable independently verifies appointment participation
        // before issuing a short-lived Daily meeting token.
        const issueToken = httpsCallable(
          functions,
          "createAppointmentMeetingToken"
        );
        const result = await issueToken({ appointmentId });

        if (!result.data?.roomUrl || !result.data?.token) {
          throw new Error("The video room could not be authorized.");
        }

        if (!cancelled) {
          setAppointment({
            roomUrl: result.data.roomUrl,
            token: result.data.token,
          });
        }
      } catch (err) {
        console.error("Unable to join appointment:", err);
        if (!cancelled) {
          setError(
            err.message ||
              "Unable to open the consultation room. Please try again."
          );
        }
      } finally {
        if (!cancelled) setLoadingRoom(false);
      }
    }

    loadAppointmentAndToken();

    return () => {
      cancelled = true;
    };
  }, [user, appointmentId]);

  useEffect(() => {
    if (!appointment || !containerRef.current) return;

    let cancelled = false;

    import("@daily-co/daily-js").then(({ default: DailyIframe }) => {
      if (cancelled) return;

      const frame = DailyIframe.createFrame(containerRef.current, {
        showLeaveButton: true,
        iframeStyle: { width: "100%", height: "500px", border: "0" },
      });

      callFrameRef.current = frame;
      frame.join({
        url: appointment.roomUrl,
        token: appointment.token,
        startVideoOff: mode === "voice",
      }).catch((err) => {
        console.error("Daily call join failed:", err);
        setError("Unable to join the consultation. Please return and try again.");
      });
    }).catch((err) => {
      console.error("Daily video client failed to load:", err);
      setError("The video service could not be loaded.");
    });

    return () => {
      cancelled = true;
      callFrameRef.current?.destroy();
      callFrameRef.current = null;
    };
  }, [appointment, mode]);

  if (loading || !user || loadingRoom) {
    return <main style={{ padding: 24 }}>Preparing your consultation room...</main>;
  }

  if (!appointmentId) {
    return <main style={{ padding: 24 }}>No appointment specified.</main>;
  }

  if (error) {
    return (
      <main style={{ padding: 24 }}>
        <p>{error}</p>
        <button onClick={() => router.back()}>Go back</button>
      </main>
    );
  }

  return (
    <main style={{ padding: 24 }}>
      <h1>{mode === "voice" ? "Voice call" : "Video call"}</h1>
      <p style={{ color: "#666" }}>
        Access is restricted to the patient and doctor assigned to this appointment.
      </p>
      <div ref={containerRef} />
    </main>
  );
}

export default function CallPage() {
  return (
    <Suspense fallback={<main style={{ padding: 24 }}>Loading...</main>}>
      <CallPageInner />
    </Suspense>
  );
}

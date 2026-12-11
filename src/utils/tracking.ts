export async function trackVisit(db: any, email: string, path: string, coachEmail?: string) {
    if (!db || !email) return;

    // We don't want to track the coach themselves
    if (coachEmail && email.toLowerCase() === coachEmail.toLowerCase()) return;

    try {
        await db.prepare(
            `INSERT INTO client_activity (client_email, path) VALUES (?, ?)`
        ).bind(email, path).run();
    } catch (e) {
        console.error("[Tracking] Error logging visit:", e);
    }
}

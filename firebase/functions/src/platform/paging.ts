import { FieldPath, type Query, type QueryDocumentSnapshot, type QuerySnapshot } from "firebase-admin/firestore";

/**
 * Every document matching [query], read [pageSize] at a time in document-id
 * order (so no extra index is needed). Use where a fixed `.limit()` would
 * silently drop people, e.g. followers or a waitlist.
 */
export async function allDocs(query: Query, pageSize = 1000): Promise<QueryDocumentSnapshot[]> {
  const ordered = query.orderBy(FieldPath.documentId()).limit(pageSize);
  const out: QueryDocumentSnapshot[] = [];
  let cursor: QueryDocumentSnapshot | null = null;
  for (;;) {
    const snap: QuerySnapshot = await (cursor ? ordered.startAfter(cursor) : ordered).get();
    out.push(...snap.docs);
    if (snap.size < pageSize) return out;
    cursor = snap.docs[snap.docs.length - 1]!;
  }
}

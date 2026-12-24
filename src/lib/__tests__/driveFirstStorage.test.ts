// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.fn();
vi.stubGlobal("fetch", fetchMock);
vi.mock("@/lib/runtimeConfig", () => ({
  getBackendConfig: () => ({
    url: "https://xgochomleomzyasmtjjm.supabase.co",
    anonKey: "sb_publishable_test",
    storageProvider: "gdrive",
  }),
}));

const makeClient = (token = "user-jwt") =>
  ({
    auth: {
      getSession: async () => ({
        data: { session: token ? { access_token: token, user: { id: "u1" } } : null },
      }),
    },
  }) as any;

beforeEach(() => {
  fetchMock.mockReset();
});

describe("driveFirstStorage", () => {
  it("builds synchronous public URLs pointing to storage-tier Drive redirect", async () => {
    const { createDriveFirstStorage } = await import("../driveFirstStorage");
    const store = createDriveFirstStorage(makeClient());
    const { data } = store.from("cms-images").getPublicUrl("/logos/school.png");
    expect(data.publicUrl).toBe(
      "https://xgochomleomzyasmtjjm.supabase.co/functions/v1/storage-tier?action=fetch&bucket=cms-images&path=logos%2Fschool.png",
    );
  });

  it("uploads small files inline via storage-tier and returns Supabase-compatible shape", async () => {
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, driveFileId: "drv1234567890", path: "u1/pic.png" }), {
        status: 200,
      }),
    );
    const { createDriveFirstStorage } = await import("../driveFirstStorage");
    const store = createDriveFirstStorage(makeClient());
    const blob = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/png" });
    const res = await store.from("profile-images").upload("u1/pic.png", blob, { contentType: "image/png", upsert: true });
    expect(res.error).toBeNull();
    expect(res.data).toEqual({ id: "drv1234567890", path: "u1/pic.png", fullPath: "profile-images/u1/pic.png" });
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://xgochomleomzyasmtjjm.supabase.co/functions/v1/storage-tier");
    const body = JSON.parse(init.body);
    expect(body.action).toBe("upload");
    expect(body.bucket).toBe("profile-images");
    expect(body.upsert).toBe(true);
    expect(init.headers.Authorization).toBe("Bearer user-jwt");
  });

  it("uses direct Google Drive resumable upload for files larger than 4 MB", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ uploadUrl: "https://www.googleapis.com/upload/session-1" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: "drv_big_1234567" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ driveFileId: "drv_big_1234567", path: "u1/video.mp4" }), { status: 200 }));
    const { createDriveFirstStorage } = await import("../driveFirstStorage");
    const store = createDriveFirstStorage(makeClient());
    const big = new Blob([new Uint8Array(4 * 1024 * 1024 + 10)], { type: "video/mp4" });
    const res = await store.from("wall-media").upload("u1/video.mp4", big, { contentType: "video/mp4" });
    expect(res.error).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).action).toBe("upload_session");
    expect(fetchMock.mock.calls[1][0]).toBe("https://www.googleapis.com/upload/session-1");
    expect(fetchMock.mock.calls[1][1].method).toBe("PUT");
    expect(JSON.parse(fetchMock.mock.calls[2][1].body).action).toBe("register_upload");
  });

  it("caches createSignedUrl per user/bucket/path and honors clearDriveSignedUrlCache", async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ signedUrl: "https://signed/one" }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ signedUrl: "https://signed/two" }), { status: 200 }));
    const { createDriveFirstStorage, clearDriveSignedUrlCache } = await import("../driveFirstStorage");
    const store = createDriveFirstStorage(makeClient());
    const a = await store.from("homework-files").createSignedUrl("u1/a.pdf", 3600);
    const b = await store.from("homework-files").createSignedUrl("u1/a.pdf", 3600);
    expect(a.data?.signedUrl).toBe("https://signed/one");
    expect(b.data?.signedUrl).toBe("https://signed/one");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    clearDriveSignedUrlCache("homework-files", "u1/a.pdf");
    const c = await store.from("homework-files").createSignedUrl("u1/a.pdf", 3600);
    expect(c.data?.signedUrl).toBe("https://signed/two");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

/* Kernel exclusive lock for a session writer. The lock lives on an open
 * file descriptor: the kernel drops it when the process exits, including
 * after a kill. flock (POSIX) and LockFileEx (Windows) are the only
 * primitives; the addon does not interpret the owner record. */

#include <node_api.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#else
#include <errno.h>
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

#ifdef _WIN32
// Lock a byte far past any owner record instead of offset 0: a Windows
// byte-range lock makes overlapping writes fail (EBUSY), even from the same
// process, and the owner JSON is written through a separate handle after the
// lock is held. Every Locker must use the same offset so exclusion still holds.
#define WIN_LOCK_OFFSET_LOW 0x7FFFFFFFu
#define WIN_LOCK_OFFSET_HIGH 0u
#define WIN_LOCK_LENGTH 1u
#endif

#ifdef _WIN32
/* Resolve the Node-API entry points from whichever host executable loaded the
 * addon (node.exe, Electron, or a packaged daemon). Linking node.lib directly
 * creates a static import of node.exe, which crashes Electron even though the
 * N-API itself is ABI-stable across both hosts. */
typedef napi_status(NAPI_CDECL* PfnGetValueStringUtf8)(napi_env, napi_value, char*, size_t, size_t*);
typedef napi_status(NAPI_CDECL* PfnThrowError)(napi_env, const char*, const char*);
typedef napi_status(NAPI_CDECL* PfnThrowTypeError)(napi_env, const char*, const char*);
typedef napi_status(NAPI_CDECL* PfnGetCbInfo)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
typedef napi_status(NAPI_CDECL* PfnGetNull)(napi_env, napi_value*);
typedef napi_status(NAPI_CDECL* PfnCreateExternal)(napi_env, void*, napi_finalize, void*, napi_value*);
typedef napi_status(NAPI_CDECL* PfnGetValueExternal)(napi_env, napi_value, void**);
typedef napi_status(NAPI_CDECL* PfnGetUndefined)(napi_env, napi_value*);
typedef napi_status(NAPI_CDECL* PfnCreateFunction)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
typedef napi_status(NAPI_CDECL* PfnSetNamedProperty)(napi_env, napi_value, const char*, napi_value);

typedef struct {
  PfnGetValueStringUtf8 get_value_string_utf8;
  PfnThrowError throw_error;
  PfnThrowTypeError throw_type_error;
  PfnGetCbInfo get_cb_info;
  PfnGetNull get_null;
  PfnCreateExternal create_external;
  PfnGetValueExternal get_value_external;
  PfnGetUndefined get_undefined;
  PfnCreateFunction create_function;
  PfnSetNamedProperty set_named_property;
} NapiApi;

static NapiApi g_napi;

static int load_napi_api(void) {
  HMODULE host = GetModuleHandleA(NULL);
  if (!host) return 0;
  g_napi.get_value_string_utf8 = (PfnGetValueStringUtf8)GetProcAddress(host, "napi_get_value_string_utf8");
  g_napi.throw_error = (PfnThrowError)GetProcAddress(host, "napi_throw_error");
  g_napi.throw_type_error = (PfnThrowTypeError)GetProcAddress(host, "napi_throw_type_error");
  g_napi.get_cb_info = (PfnGetCbInfo)GetProcAddress(host, "napi_get_cb_info");
  g_napi.get_null = (PfnGetNull)GetProcAddress(host, "napi_get_null");
  g_napi.create_external = (PfnCreateExternal)GetProcAddress(host, "napi_create_external");
  g_napi.get_value_external = (PfnGetValueExternal)GetProcAddress(host, "napi_get_value_external");
  g_napi.get_undefined = (PfnGetUndefined)GetProcAddress(host, "napi_get_undefined");
  g_napi.create_function = (PfnCreateFunction)GetProcAddress(host, "napi_create_function");
  g_napi.set_named_property = (PfnSetNamedProperty)GetProcAddress(host, "napi_set_named_property");
  return g_napi.get_value_string_utf8 && g_napi.throw_error && g_napi.throw_type_error &&
         g_napi.get_cb_info && g_napi.get_null && g_napi.create_external &&
         g_napi.get_value_external && g_napi.get_undefined && g_napi.create_function &&
         g_napi.set_named_property;
}

#define napi_get_value_string_utf8 g_napi.get_value_string_utf8
#define napi_throw_error g_napi.throw_error
#define napi_throw_type_error g_napi.throw_type_error
#define napi_get_cb_info g_napi.get_cb_info
#define napi_get_null g_napi.get_null
#define napi_create_external g_napi.create_external
#define napi_get_value_external g_napi.get_value_external
#define napi_get_undefined g_napi.get_undefined
#define napi_create_function g_napi.create_function
#define napi_set_named_property g_napi.set_named_property
#endif

typedef struct {
#ifdef _WIN32
  HANDLE handle;
#else
  int fd;
#endif
} SessionLockHandle;

static void finalize_handle(napi_env env, void* data, void* hint) {
  (void)env;
  (void)hint;
  SessionLockHandle* lock = (SessionLockHandle*)data;
  if (!lock) return;
#ifdef _WIN32
  if (lock->handle != INVALID_HANDLE_VALUE) {
    UnlockFile(lock->handle, WIN_LOCK_OFFSET_LOW, WIN_LOCK_OFFSET_HIGH, WIN_LOCK_LENGTH, 0);
    CloseHandle(lock->handle);
    lock->handle = INVALID_HANDLE_VALUE;
  }
#else
  if (lock->fd >= 0) {
    flock(lock->fd, LOCK_UN);
    close(lock->fd);
    lock->fd = -1;
  }
#endif
  free(lock);
}

static napi_value throw_errno(napi_env env, const char* prefix) {
  char buf[256];
#ifdef _WIN32
  snprintf(buf, sizeof(buf), "%s (win32 %lu)", prefix, (unsigned long)GetLastError());
#else
  snprintf(buf, sizeof(buf), "%s (%s)", prefix, strerror(errno));
#endif
  napi_throw_error(env, NULL, buf);
  return NULL;
}

static int read_path(napi_env env, napi_value value, char* out, size_t cap) {
  size_t len = 0;
  if (napi_get_value_string_utf8(env, value, NULL, 0, &len) != napi_ok) return -1;
  if (len + 1 > cap) return -1;
  if (napi_get_value_string_utf8(env, value, out, cap, &len) != napi_ok) return -1;
  return 0;
}

#ifdef _WIN32
static int inode_of_handle(HANDLE handle, DWORD* volume, DWORD* index_hi, DWORD* index_lo) {
  BY_HANDLE_FILE_INFORMATION info;
  if (!GetFileInformationByHandle(handle, &info)) return -1;
  *volume = info.dwVolumeSerialNumber;
  *index_hi = info.nFileIndexHigh;
  *index_lo = info.nFileIndexLow;
  return 0;
}

static int path_matches(const char* path, HANDLE handle) {
  HANDLE other = CreateFileA(path, FILE_READ_ATTRIBUTES,
                             FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                             NULL, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, NULL);
  if (other == INVALID_HANDLE_VALUE) return 0;
  DWORD v1, h1, l1, v2, h2, l2;
  int ok = inode_of_handle(handle, &v1, &h1, &l1) == 0 &&
           inode_of_handle(other, &v2, &h2, &l2) == 0 &&
           v1 == v2 && h1 == h2 && l1 == l2;
  CloseHandle(other);
  return ok;
}
#else
static int path_matches(const char* path, int fd) {
  struct stat held;
  struct stat named;
  if (fstat(fd, &held) != 0) return 0;
  if (stat(path, &named) != 0) return 0;
  return held.st_dev == named.st_dev && held.st_ino == named.st_ino;
}
#endif

static napi_value TryLock(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  char path[4096];
  if (argc < 1 || read_path(env, argv[0], path, sizeof(path)) != 0) {
    napi_throw_type_error(env, NULL, "tryLock(path) requires a path string");
    return NULL;
  }

  for (int attempt = 0; attempt < 8; attempt++) {
    SessionLockHandle* lock = (SessionLockHandle*)calloc(1, sizeof(SessionLockHandle));
    if (!lock) {
      napi_throw_error(env, NULL, "out of memory");
      return NULL;
    }
#ifdef _WIN32
    lock->handle = CreateFileA(path, GENERIC_READ | GENERIC_WRITE,
                               FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                               NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (lock->handle == INVALID_HANDLE_VALUE) {
      free(lock);
      return throw_errno(env, "open lock file failed");
    }
    OVERLAPPED ov;
    memset(&ov, 0, sizeof(ov));
    ov.Offset = WIN_LOCK_OFFSET_LOW;
    ov.OffsetHigh = WIN_LOCK_OFFSET_HIGH;
    if (!LockFileEx(lock->handle, LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY, 0, WIN_LOCK_LENGTH, 0, &ov)) {
      CloseHandle(lock->handle);
      free(lock);
      napi_value nil;
      napi_get_null(env, &nil);
      return nil;
    }
    if (!path_matches(path, lock->handle)) {
      UnlockFile(lock->handle, WIN_LOCK_OFFSET_LOW, WIN_LOCK_OFFSET_HIGH, WIN_LOCK_LENGTH, 0);
      CloseHandle(lock->handle);
      free(lock);
      continue;
    }
#else
    lock->fd = open(path, O_RDWR | O_CREAT, 0600);
    if (lock->fd < 0) {
      free(lock);
      return throw_errno(env, "open lock file failed");
    }
    if (fcntl(lock->fd, F_SETFD, FD_CLOEXEC) != 0) {
      close(lock->fd);
      free(lock);
      return throw_errno(env, "fcntl(FD_CLOEXEC) failed");
    }
    if (flock(lock->fd, LOCK_EX | LOCK_NB) != 0) {
      int busy = (errno == EWOULDBLOCK || errno == EAGAIN);
      close(lock->fd);
      free(lock);
      if (!busy) return throw_errno(env, "flock failed");
      napi_value nil;
      napi_get_null(env, &nil);
      return nil;
    }
    if (!path_matches(path, lock->fd)) {
      flock(lock->fd, LOCK_UN);
      close(lock->fd);
      free(lock);
      continue;
    }
#endif
    napi_value external;
    napi_create_external(env, lock, finalize_handle, NULL, &external);
    return external;
  }
  napi_throw_error(env, NULL, "lock path kept changing during acquire");
  return NULL;
}

static napi_value Unlock(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value argv[1];
  napi_get_cb_info(env, info, &argc, argv, NULL, NULL);
  void* data = NULL;
  if (argc < 1 || napi_get_value_external(env, argv[0], &data) != napi_ok || !data) {
    napi_throw_type_error(env, NULL, "unlock(handle) requires a lock handle");
    return NULL;
  }
  SessionLockHandle* lock = (SessionLockHandle*)data;
#ifdef _WIN32
  if (lock->handle != INVALID_HANDLE_VALUE) {
    UnlockFile(lock->handle, WIN_LOCK_OFFSET_LOW, WIN_LOCK_OFFSET_HIGH, WIN_LOCK_LENGTH, 0);
    CloseHandle(lock->handle);
    lock->handle = INVALID_HANDLE_VALUE;
  }
#else
  if (lock->fd >= 0) {
    flock(lock->fd, LOCK_UN);
    close(lock->fd);
    lock->fd = -1;
  }
#endif
  napi_value undef;
  napi_get_undefined(env, &undef);
  return undef;
}

static napi_value Init(napi_env env, napi_value exports) {
#ifdef _WIN32
  if (!load_napi_api()) return NULL;
#endif
  napi_value try_lock;
  napi_value unlock;
  napi_create_function(env, "tryLock", NAPI_AUTO_LENGTH, TryLock, NULL, &try_lock);
  napi_create_function(env, "unlock", NAPI_AUTO_LENGTH, Unlock, NULL, &unlock);
  napi_set_named_property(env, exports, "tryLock", try_lock);
  napi_set_named_property(env, exports, "unlock", unlock);
  return exports;
}

NAPI_MODULE(NODE_GYP_MODULE_NAME, Init)

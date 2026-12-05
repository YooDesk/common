#ifndef REMOTE_PLUGIN_ABI_H
#define REMOTE_PLUGIN_ABI_H
#include <stddef.h>
#include <stdint.h>
#define REMOTE_PLUGIN_ABI_VERSION 1u

typedef struct {
    uint8_t *data;
    size_t len;
    size_t capacity;
} RemotePluginBuffer;

typedef int32_t (*RemotePluginCall)(void *, const uint8_t *, size_t, RemotePluginBuffer *);
typedef void (*RemotePluginFree)(RemotePluginBuffer);

typedef struct {
    uint32_t abi_version;
    size_t struct_size;
    void *context;
    RemotePluginCall access;
    RemotePluginFree free;
} RemotePluginHostApi;

typedef struct {
    uint32_t abi_version;
    size_t struct_size;
    const char *id;
    int32_t (*start)(const RemotePluginHostApi *, const uint8_t *, size_t, void **, RemotePluginBuffer *);
    RemotePluginCall command;
    void (*stop)(void *);
    RemotePluginFree free;
    int32_t (*worker)(const uint8_t *, size_t, RemotePluginBuffer *);
} RemotePluginApi;

typedef const RemotePluginApi *(*RemotePluginEntry)(void);
/* The library exports only: const RemotePluginApi *yd_plugin_v1(void). */
#endif

#ifndef YOODESK_PLUGIN_ABI_H
#define YOODESK_PLUGIN_ABI_H
#include <stddef.h>
#include <stdint.h>
#define YOODESK_PLUGIN_ABI_VERSION 1u

typedef struct {
    uint8_t *data;
    size_t len;
    size_t capacity;
} YoodeskBuffer;

typedef int32_t (*YoodeskCall)(void *, const uint8_t *, size_t, YoodeskBuffer *);
typedef void (*YoodeskFree)(YoodeskBuffer);

typedef struct {
    uint32_t abi_version;
    size_t struct_size;
    void *context;
    YoodeskCall access;
    YoodeskFree free;
} YoodeskHostApi;

typedef struct {
    uint32_t abi_version;
    size_t struct_size;
    const char *id;
    int32_t (*start)(const YoodeskHostApi *, const uint8_t *, size_t, void **, YoodeskBuffer *);
    YoodeskCall command;
    void (*stop)(void *);
    YoodeskFree free;
    int32_t (*worker)(const uint8_t *, size_t, YoodeskBuffer *);
} YoodeskPluginApi;

typedef const YoodeskPluginApi *(*YoodeskPluginEntry)(void);
/* The library exports only: const YoodeskPluginApi *yd_plugin_v1(void). */
#endif

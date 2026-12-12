#pragma once

#include <stdbool.h>
#include <stddef.h>

#ifdef _WIN32
#define NAPI_CALL __cdecl
#else
#define NAPI_CALL
#endif

typedef void* napi_env;
typedef void* napi_value;
typedef void* napi_callback_info;
typedef napi_value (NAPI_CALL *napi_callback)(napi_env, napi_callback_info);
typedef int (NAPI_CALL *napi_create_function_fn)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
typedef int (NAPI_CALL *napi_set_named_property_fn)(napi_env, napi_value, const char*, napi_value);
typedef int (NAPI_CALL *napi_get_boolean_fn)(napi_env, bool, napi_value*);

static void* node_symbol(const char* name);

static napi_value node_boolean(napi_env env, bool value) {
    napi_get_boolean_fn get = (napi_get_boolean_fn)node_symbol("napi_get_boolean");
    napi_value result = NULL;
    if (get) get(env, value, &result);
    return result;
}

static napi_value export_function(napi_env env, napi_value exports, const char* name, napi_callback callback) {
    napi_create_function_fn create = (napi_create_function_fn)node_symbol("napi_create_function");
    napi_set_named_property_fn set = (napi_set_named_property_fn)node_symbol("napi_set_named_property");
    napi_value fn = NULL;
    if (create && set && create(env, name, (size_t)-1, callback, NULL, &fn) == 0)
        set(env, exports, name, fn);
    return exports;
}

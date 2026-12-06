// Stand-in for Android's <android/log.h>: the log goes to stderr (see host/main.cpp).
#ifndef HOST_ANDROID_LOG_H
#define HOST_ANDROID_LOG_H

#ifdef __cplusplus
extern "C" {
#endif

enum {
  ANDROID_LOG_VERBOSE = 2,
  ANDROID_LOG_DEBUG,
  ANDROID_LOG_INFO,
  ANDROID_LOG_WARN,
  ANDROID_LOG_ERROR,
};

int __android_log_print(int priority, const char *tag, const char *format, ...)
    __attribute__((format(printf, 3, 4)));

#ifdef __cplusplus
}
#endif

#endif

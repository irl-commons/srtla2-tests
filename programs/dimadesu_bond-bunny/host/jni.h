// Stand-in for <jni.h>, enough to compile Bond Bunny's JNI wrapper without a Java VM.
// A jstring is a C string. The array functions belong to the statistics calls, which
// host/main.cpp never makes.
#ifndef HOST_JNI_H
#define HOST_JNI_H

#define JNIEXPORT
#define JNICALL
#define JNI_FALSE 0
#define JNI_TRUE 1

typedef int jint;
typedef int jsize;
typedef double jdouble;
typedef unsigned char jboolean;
typedef void *jobject;
typedef jobject jclass;
typedef jobject jstring;
typedef jobject jobjectArray;
typedef jobject jintArray;
typedef jobject jdoubleArray;
typedef jobject jbooleanArray;

struct JNIEnv {
  const char *GetStringUTFChars(jstring text, jboolean *) { return static_cast<const char *>(text); }
  void ReleaseStringUTFChars(jstring, const char *) {}
  jstring NewStringUTF(const char *) { return nullptr; }
  jclass FindClass(const char *) { return nullptr; }
  jobjectArray NewObjectArray(jsize, jclass, jobject) { return nullptr; }
  jintArray NewIntArray(jsize) { return nullptr; }
  jdoubleArray NewDoubleArray(jsize) { return nullptr; }
  jbooleanArray NewBooleanArray(jsize) { return nullptr; }
  void SetObjectArrayElement(jobjectArray, jsize, jobject) {}
  void SetIntArrayRegion(jintArray, jsize, jsize, const jint *) {}
  void SetDoubleArrayRegion(jdoubleArray, jsize, jsize, const jdouble *) {}
  void SetBooleanArrayRegion(jbooleanArray, jsize, jsize, const jboolean *) {}
};

#endif

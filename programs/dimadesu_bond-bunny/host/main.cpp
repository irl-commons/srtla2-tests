// Stand-in for Bond Bunny's SrtlaSender.java: one socket per network, handed to the JNI
// wrapper under the app's virtual addresses, then the same start call.
//
//   bond-bunny-srtla LISTEN_PORT RECEIVER_HOST RECEIVER_PORT LINKS_FILE
//
// LINKS_FILE has one local IPv4 address per line, as for srtla_send. On Android the app
// binds each socket to a network; here it is bound to the address of a link.
#include <jni.h>
#include <android/log.h>

#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <string>

extern "C" {
jint Java_com_dimadesu_bondbunny_NativeSrtlaJni_createUdpSocketNative(JNIEnv *, jclass);
void Java_com_dimadesu_bondbunny_NativeSrtlaJni_setNetworkSocket(JNIEnv *, jclass, jstring, jstring, jint, jint);
jint Java_com_dimadesu_bondbunny_NativeSrtlaJni_startSrtlaNative(JNIEnv *, jclass, jstring, jstring, jstring, jstring);

int __android_log_print(int, const char *tag, const char *format, ...) {
  va_list arguments;
  va_start(arguments, format);
  flockfile(stderr);
  fprintf(stderr, "%s: ", tag);
  vfprintf(stderr, format, arguments);
  size_t length = strlen(format);
  if (length == 0 || format[length - 1] != '\n') fputc('\n', stderr);
  funlockfile(stderr);
  va_end(arguments);
  return 0;
}
}

static jstring text(const std::string &value) { return const_cast<char *>(value.c_str()); }

int main(int argc, char **argv) {
  if (argc != 5) {
    fprintf(stderr, "Usage: %s LISTEN_PORT RECEIVER_HOST RECEIVER_PORT LINKS_FILE\n", argv[0]);
    return 2;
  }
  // SrtlaSender.getVirtualIPForNetworkType() and getNetworkTypeId(): Wi-Fi, cellular, Ethernet.
  static const struct { const char *address; jint type; } networks[] = {
      {"10.0.1.1", 1}, {"10.0.2.1", 2}, {"10.0.3.1", 3}};
  JNIEnv env;
  const std::string links = argv[4];
  const std::string virtual_file = links + ".virtual";
  std::ifstream input(links);
  std::ofstream output(virtual_file);
  std::string address;
  size_t count = 0;
  while (std::getline(input, address)) {
    if (address.empty()) continue;
    if (count == sizeof(networks) / sizeof(networks[0])) {
      fprintf(stderr, "At most three links\n");
      return 2;
    }
    sockaddr_in local{};
    local.sin_family = AF_INET;
    if (inet_pton(AF_INET, address.c_str(), &local.sin_addr) != 1) {
      fprintf(stderr, "Not an IPv4 address: %s\n", address.c_str());
      return 2;
    }
    const int fd = Java_com_dimadesu_bondbunny_NativeSrtlaJni_createUdpSocketNative(&env, nullptr);
    if (fd < 0 || bind(fd, reinterpret_cast<sockaddr *>(&local), sizeof(local)) != 0) {
      perror(address.c_str());
      return 1;
    }
    Java_com_dimadesu_bondbunny_NativeSrtlaJni_setNetworkSocket(
        &env, nullptr, text(networks[count].address), text(address), networks[count].type, fd);
    output << networks[count].address << '\n';
    count++;
  }
  output.close();
  if (count == 0 || !output) {
    fprintf(stderr, "No links in %s\n", links.c_str());
    return 2;
  }
  if (Java_com_dimadesu_bondbunny_NativeSrtlaJni_startSrtlaNative(
          &env, nullptr, text(argv[1]), text(argv[2]), text(argv[3]), text(virtual_file)) != 0) {
    return 1;
  }
  for (;;) pause();
}

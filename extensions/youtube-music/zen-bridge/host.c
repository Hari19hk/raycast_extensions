#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <signal.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <poll.h>
#include <stdint.h>
#include <errno.h>

#define SOCKET_PATH "/tmp/raycast_ytm.sock"
#define BUFFER_SIZE 65536
#define MAX_MSG_SIZE (10 * 1024 * 1024)

static int server_fd = -1;
static int active_client_fd = -1;

void cleanup_and_exit(int sig) {
    (void)sig;
    if (active_client_fd >= 0) {
        close(active_client_fd);
        active_client_fd = -1;
    }
    if (server_fd >= 0) {
        close(server_fd);
        server_fd = -1;
    }
    unlink(SOCKET_PATH);
    exit(0);
}

// Read exactly n bytes
static int read_exact(int fd, void *buf, size_t n) {
    size_t total = 0;
    char *p = (char *)buf;
    while (total < n) {
        ssize_t r = read(fd, p + total, n - total);
        if (r <= 0) {
            return -1; // EOF or error
        }
        total += (size_t)r;
    }
    return 0;
}

// Write exactly n bytes
static int write_exact(int fd, const void *buf, size_t n) {
    size_t total = 0;
    const char *p = (const char *)buf;
    while (total < n) {
        ssize_t w = write(fd, p + total, n - total);
        if (w <= 0) {
            return -1;
        }
        total += (size_t)w;
    }
    return 0;
}

int main(void) {
    // Setup signal handlers
    signal(SIGINT, cleanup_and_exit);
    signal(SIGTERM, cleanup_and_exit);
    signal(SIGPIPE, SIG_IGN); // Ignore broken pipe

    // Remove any stale socket
    unlink(SOCKET_PATH);

    // Create Unix Domain Socket
    server_fd = socket(AF_UNIX, SOCK_STREAM, 0);
    if (server_fd < 0) {
        perror("socket");
        return 1;
    }

    struct sockaddr_un addr;
    memset(&addr, 0, sizeof(addr));
    addr.sun_family = AF_UNIX;
    strncpy(addr.sun_path, SOCKET_PATH, sizeof(addr.sun_path) - 1);

    if (bind(server_fd, (struct sockaddr *)&addr, sizeof(addr)) < 0) {
        perror("bind");
        cleanup_and_exit(1);
    }

    if (listen(server_fd, 5) < 0) {
        perror("listen");
        cleanup_and_exit(1);
    }

    // Set socket permissions (user only)
    chmod(SOCKET_PATH, 0600);

    // Main event loop using poll()
    // fds[0]: stdin (from Zen)
    // fds[1]: server_fd (incoming Raycast connections)
    // fds[2]: active_client_fd (Raycast client if connected)
    struct pollfd fds[3];

    while (1) {
        fds[0].fd = STDIN_FILENO;
        fds[0].events = POLLIN;
        fds[0].revents = 0;

        fds[1].fd = server_fd;
        fds[1].events = (active_client_fd < 0) ? POLLIN : 0;
        fds[1].revents = 0;

        fds[2].fd = active_client_fd;
        fds[2].events = (active_client_fd >= 0) ? POLLIN : 0;
        fds[2].revents = 0;

        int nfds = (active_client_fd >= 0) ? 3 : 2;
        int ret = poll(fds, nfds, -1);
        if (ret < 0) {
            if (errno == EINTR) continue;
            break;
        }

        // 1. Data or EOF from Zen (stdin)
        if (fds[0].revents & (POLLIN | POLLHUP | POLLERR)) {
            uint32_t msg_len = 0;
            if (read_exact(STDIN_FILENO, &msg_len, 4) != 0) {
                // Zen closed stdin -> Zen has terminated!
                cleanup_and_exit(0);
            }

            if (msg_len > MAX_MSG_SIZE) {
                cleanup_and_exit(1);
            }

            char *msg_buf = malloc((size_t)msg_len + 1);
            if (msg_buf) {
                if (read_exact(STDIN_FILENO, msg_buf, msg_len) == 0) {
                    msg_buf[msg_len] = '\0';
                    // Forward response to Raycast client if waiting
                    if (active_client_fd >= 0) {
                        write_exact(active_client_fd, msg_buf, msg_len);
                        write_exact(active_client_fd, "\n", 1);
                        close(active_client_fd);
                        active_client_fd = -1;
                    }
                }
                free(msg_buf);
            }
        }

        // 2. Incoming Raycast connection
        if (fds[1].revents & POLLIN) {
            int client = accept(server_fd, NULL, NULL);
            if (client >= 0) {
                if (active_client_fd >= 0) {
                    close(active_client_fd);
                }
                active_client_fd = client;
            }
        }

        // 3. Data from Raycast client
        if (active_client_fd >= 0 && (fds[2].revents & (POLLIN | POLLHUP | POLLERR))) {
            char buffer[BUFFER_SIZE];
            ssize_t n = read(active_client_fd, buffer, sizeof(buffer) - 1);
            if (n > 0) {
                buffer[n] = '\0';
                // Trim trailing newline or whitespace
                while (n > 0 && (buffer[n - 1] == '\n' || buffer[n - 1] == '\r')) {
                    buffer[--n] = '\0';
                }

                // Send to Zen using Native Messaging framing (4-byte length + body)
                uint32_t len = (uint32_t)n;
                if (write_exact(STDOUT_FILENO, &len, 4) == 0) {
                    write_exact(STDOUT_FILENO, buffer, len);
                    fflush(stdout);
                }
            } else {
                // Client closed socket (EOF) or error
                close(active_client_fd);
                active_client_fd = -1;
            }
        }
    }

    cleanup_and_exit(0);
    return 0;
}

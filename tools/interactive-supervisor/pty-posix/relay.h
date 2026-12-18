#ifndef SUP_PTY_RELAY_H
#define SUP_PTY_RELAY_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <time.h>
#include <signal.h>
#include <sys/types.h>
#include <termios.h>
#include <sys/ioctl.h>
#include <sys/stat.h>

#define JSON_LIMIT 65536u
#define SAFE_INTEGER UINT64_C(9007199254740991)
typedef enum { J_NULL, J_BOOL, J_NUMBER, J_STRING, J_ARRAY, J_OBJECT } JsonKind;
typedef struct Json Json;
struct Json {
    JsonKind kind;
    char *key, *string;
    size_t length;
    uint64_t number;
    bool boolean;
    Json *child, *next;
};
typedef enum {
    S_LAUNCH, S_CONTROL, S_REMOTE_CONFIG, S_AWAY_CONFIG, S_LOCK,
    S_EXIT, S_PS, S_CLEAR, S_CONFIRM, S_DENY, S_REMOTE_STATE,
    S_AWAY, S_HOOK, S_INPUT, S_SUBMIT, S_POLICY, S_CHOICE,
    S_PROOF, S_APPROVE, S_INTERRUPT
} Schema;
Json *json_parse(const unsigned char *bytes, size_t length);
void json_free(Json *value);
const Json *json_get(const Json *object, const char *key);
bool json_schema(const Json *value, Schema schema);
bool json_equal(const Json *a, const Json *b);
unsigned char *json_emit(const Json *value, size_t *length);

typedef enum { K_KEYBOARD, K_KEY_UP, K_MOUSE_MOVE, K_MOUSE_CLICK,
    K_MOUSE_WHEEL, K_FOCUS, K_REPLY, K_UNKNOWN, K_REMOTE, K_COUNT } InputKind;
typedef void (*InputNote)(void *context, InputKind kind, const char *shape,
    const unsigned char *bytes, size_t length, bool dropped, bool plain_enter);
typedef struct {
    unsigned char pending[256];
    size_t length;
    uint64_t started;
    bool blocked, discard;
    InputNote note;
    void *context;
} InputLexer;
void input_init(InputLexer *lexer, InputNote note, void *context);
void input_boundary(InputLexer *lexer, bool blocked);
void input_ownership(InputLexer *lexer, bool blocked);
void input_feed(InputLexer *lexer, const unsigned char *bytes, size_t length, uint64_t now);
void input_flush(InputLexer *lexer, uint64_t now);

typedef struct {
    uint64_t now, mono, epoch, plain_enter_epoch, output_at, output_bytes, capture_bytes;
    uint64_t lock_until, lock_deadline, denied_output;
    uint64_t paste_epoch;
    /* 12-18 (KB B105): the relay's own last denial — when, at which key epoch and output boundary. 0 deny_at = none. */
    uint64_t deny_at, deny_epoch, deny_output;
    int pid;
    const char *nonce, *lock_id, *exit_lock_id, *paste_id;
    bool alive, fault, pending, locked, pc_blocked, exit_requested, confirmed, resized;
    bool away, deny_configured, hook_clear, remote_valid, remote_online, approval_verified;
    const char *session_hash, *approval_profile;
    const Json *control, *policy, *proof, *confirm;
    const Json *processed_ids, *approved_windows;
} RelayState;
typedef struct { unsigned char bytes[16400]; size_t length; bool delayed; } BytePlan;
bool validate_request(Schema schema, const Json *request, const RelayState *state, BytePlan *plan);
bool lock_active(const RelayState *state);
bool validate_lock(const Json *request, const RelayState *state);
typedef uint64_t (*ClockRead)(void *context);
bool clock_tick(RelayState *state, ClockRead wall, ClockRead monotonic, void *context);
typedef struct { bool blocked; uint64_t until, deadline; } PcLease;
typedef enum { OWNER_UNKNOWN=-1, OWNER_DEAD=0, OWNER_ALIVE=1 } OwnerLife;
PcLease ownership_next(PcLease previous, OwnerLife owner, const Json *away,
    const Json *remote, uint64_t wall, uint64_t mono);

typedef struct {
    struct termios input, output;
    struct winsize size;
    int input_flags, output_flags;
    bool input_tty, output_tty, same_tty, input_changed, output_changed;
    bool input_flags_changed, output_flags_changed, restored;
} TerminalSaved;
typedef struct {
    int (*getattr)(int, struct termios *);
    int (*setattr)(int, int, const struct termios *);
    ssize_t (*write)(int, const void *, size_t);
    pid_t (*forkpty)(int *, char *, const struct termios *, const struct winsize *);
    pid_t (*waitpid)(pid_t, int *, int);
} PlatformOps;
extern const PlatformOps PLATFORM_DEFAULTS;
bool terminal_save_with(TerminalSaved *saved, const PlatformOps *ops);
bool terminal_raw_with(TerminalSaved *saved, const PlatformOps *ops);
bool restore_terminal_with(TerminalSaved *saved, const unsigned char *reset, size_t length, const PlatformOps *ops);
pid_t spawn_pty_with(const char *executable, char *const args[], const char *cwd,
    const struct termios *term, const struct winsize *size, int *master, const PlatformOps *ops);
int reap_child_with(pid_t pid, int *code, const PlatformOps *ops);
bool terminal_save(TerminalSaved *saved);
bool terminal_raw(TerminalSaved *saved);
bool restore_terminal(TerminalSaved *saved, const unsigned char *reset, size_t length);
bool terminal_size(struct winsize *size);
pid_t spawn_pty(const char *executable, char *const args[], const char *cwd,
    const struct termios *term, const struct winsize *size, int *master);
bool resize_pty(int master, const struct winsize *size);
int reap_child(pid_t pid, int *code);
OwnerLife owner_alive(pid_t pid);
bool peer_same_uid(int socket);
uint64_t platform_monotonic_ms(void);
typedef struct {
    int listener,client,directory;
    dev_t device;ino_t inode;
    char name[128];
    unsigned char bytes[JSON_LIMIT+1];size_t length;
    uint64_t deadline;bool failed;
} Ipc;
void ipc_init(Ipc *ipc);
bool ipc_open(Ipc *ipc,const char *path);
Json *ipc_read(Ipc *ipc,uint64_t mono,bool (*peer_check)(int));
void ipc_reply(Ipc *ipc,bool accepted,uint64_t epoch,const char *paste_id,const Json *request,bool uncertain);
void ipc_close(Ipc *ipc);
void ipc_stop(Ipc *ipc);
int install_signals(void);
bool take_signal(int signal_number);
void close_signals(void);
typedef struct {
    Json *value;
    dev_t device;
    ino_t inode;
    off_t size;
    struct timespec modified;
} Snapshot;
typedef enum { SNAP_ABSENT, SNAP_INVALID, SNAP_OK } SnapshotResult;
int control_directory(const char *path, bool private_mode);
SnapshotResult read_snapshot(int directory, const char *name, Schema schema, Snapshot *snapshot);
SnapshotResult read_json_snapshot(int directory, const char *name, Snapshot *snapshot);
bool snapshot_unchanged(int directory, const char *name, const Snapshot *snapshot);
void snapshot_free(Snapshot *snapshot);
bool save_atomic(int directory, const char *name, const Json *value);
typedef struct { bool present;dev_t device;ino_t inode;off_t size;struct timespec modified; } FileStamp;
bool file_unchanged(int directory,const char *name,const FileStamp *stamp);
bool permission_hook_clear(int directory,const char *name,FileStamp *stamp);
bool hook_generation(int directory,const char *name,FileStamp *stamp,uint64_t *version);
typedef struct {
    uint32_t kitty_depth[2];
    bool kitty_set[2], alternate, fault, unknown;
    unsigned alt_modes[3];
    size_t alt_count, sequence_length;
    unsigned parser;
    bool osc;
    unsigned char sequence[256];
} ModeTracker;
void mode_track(ModeTracker *tracker, const unsigned char *bytes, size_t length);
bool mode_cleanup(const ModeTracker *tracker, unsigned char *bytes, size_t capacity, size_t *length);
typedef struct {
    int directory, ansi, order;
    uint64_t end, order_end, last_output_at, last_big_output_at;
    ModeTracker modes;
} Capture;
bool capture_open(Capture *capture, int directory);
bool capture_current(const Capture *capture);
bool capture_chunk(Capture *capture, const unsigned char *bytes, size_t length,
    uint64_t epoch, unsigned rows, unsigned cols, uint64_t wall, uint64_t mono, uint64_t last_input_mono);
bool capture_chunk_with(Capture *capture, const unsigned char *bytes, size_t length,
    uint64_t epoch, unsigned rows, unsigned cols, uint64_t wall, uint64_t mono, uint64_t last_input_mono,
    ssize_t (*write_fn)(int, const void *, size_t));
void capture_close(Capture *capture);
/* Manual byte streams only. Automatic command transactions never use a queue. */
typedef struct { unsigned char *bytes; size_t head, length, capacity; } Queue;
bool queue_add(Queue *queue, const unsigned char *bytes, size_t length);
bool queue_flush(Queue *queue, int fd);
bool queue_flush_with(Queue *queue, int fd, ssize_t (*write_fn)(int, const void *, size_t));
#endif

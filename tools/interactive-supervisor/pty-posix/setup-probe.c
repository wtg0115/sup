/* Test executable only: main.c runs unchanged with PlatformOps injection. */
#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

static PlatformOps probe_ops;
static const char *probe_kind;
static unsigned injected,restore_writes;
static size_t master_bytes;static unsigned master_eio;
static ssize_t probe_read(int fd,void *bytes,size_t length) {
    int original_error=errno;bool master=fd>2 && isatty(fd);errno=original_error;
    if(master && !injected && (!strcmp(probe_kind,"read-eintr") || !strcmp(probe_kind,"read-eagain"))) {
        injected++;errno=!strcmp(probe_kind,"read-eintr")?EINTR:EAGAIN;return -1;
    }
    ssize_t count=read(fd,bytes,length);int saved=errno;
    if(fd>2 && isatty(fd)) {
        if(count>0) master_bytes+=(size_t)count;
        if(count<0 && saved==EIO) master_eio++;
    }
    errno=saved;return count;
}
static unsigned capture_writes;
static ssize_t probe_capture_write(int fd,const void *bytes,size_t length) {
    capture_writes++;
    if(!injected && ((!strcmp(probe_kind,"capture-write") && capture_writes==1) ||
        (!strcmp(probe_kind,"order-write") && capture_writes==2))) { injected++;errno=EIO;return -1; }
    return write(fd,bytes,length);
}
static bool probe_capture(Capture *c,const unsigned char *bytes,size_t length,uint64_t epoch,
    unsigned rows,unsigned cols,uint64_t wall,uint64_t mono,uint64_t input) {
    return capture_chunk_with(c,bytes,length,epoch,rows,cols,wall,mono,input,probe_capture_write);
}
static int probe_getattr(int fd,struct termios *term) {
    if((!strcmp(probe_kind,"get0") && fd==0) || (!strcmp(probe_kind,"get1") && fd==1)) {
        injected++;errno=EIO;return -1;
    }
    return tcgetattr(fd,term);
}
static int probe_setattr(int fd,int action,const struct termios *term) {
    if(!injected && ((!strcmp(probe_kind,"set0") && fd==0) || (!strcmp(probe_kind,"set1") && fd==1))) {
        injected++;errno=EIO;return -1;
    }
    return tcsetattr(fd,action,term);
}
static ssize_t probe_write(int fd,const void *bytes,size_t length) {
    restore_writes++;
    if(!strcmp(probe_kind,"restore-error")) { injected++;errno=EIO;return -1; }
    if(!strcmp(probe_kind,"restore-partial")) { injected++;return write(fd,bytes,2); }
    return write(fd,bytes,length);
}
static pid_t probe_forkpty(int *master,char *name,const struct termios *term,const struct winsize *size) {
    if(!strcmp(probe_kind,"fork")) { injected++;errno=EAGAIN;return -1; }
    return PLATFORM_DEFAULTS.forkpty(master,name,term,size);
}
static bool probe_save(TerminalSaved *s) { return terminal_save_with(s,&probe_ops); }
static bool probe_raw(TerminalSaved *s) { return terminal_raw_with(s,&probe_ops); }
static bool probe_restore(TerminalSaved *s,const unsigned char *bytes,size_t length) { return restore_terminal_with(s,bytes,length,&probe_ops); }
static pid_t probe_spawn(const char *exe,char *const args[],const char *cwd,const struct termios *term,const struct winsize *size,int *master) {
    return spawn_pty_with(exe,args,cwd,term,size,master,&probe_ops);
}
#define terminal_save probe_save
#define terminal_raw probe_raw
#define restore_terminal probe_restore
#define spawn_pty probe_spawn
#define read probe_read
#define capture_chunk probe_capture
#define main relay_program
#include "main.c"
#undef main
#undef terminal_save
#undef terminal_raw
#undef restore_terminal
#undef spawn_pty
#undef read
#undef capture_chunk

static void same_termios(const struct termios *before,const struct termios *after) {
    assert(before->c_iflag==after->c_iflag && before->c_oflag==after->c_oflag &&
        before->c_cflag==after->c_cflag && before->c_lflag==after->c_lflag &&
        cfgetispeed(before)==cfgetispeed(after) && cfgetospeed(before)==cfgetospeed(after) &&
        !memcmp(before->c_cc,after->c_cc,sizeof before->c_cc));
}
int main(int argc,char **argv) {
    assert(argc==3);probe_kind=argv[1];probe_ops=PLATFORM_DEFAULTS;
    probe_ops.getattr=probe_getattr;probe_ops.setattr=probe_setattr;
    probe_ops.write=probe_write;probe_ops.forkpty=probe_forkpty;
    TerminalSaved before;assert(terminal_save(&before));
    int descriptors[256];for(int fd=0;fd<256;fd++) descriptors[fd]=fcntl(fd,F_GETFD);
    struct sigaction original[8];const int watched_signals[]={SIGCHLD,SIGWINCH,SIGTERM,SIGHUP,SIGINT,SIGTSTP,SIGCONT,SIGPIPE};
    for(size_t i=0;i<8;i++) assert(sigaction(watched_signals[i],NULL,&original[i])==0);
    char *args[]={argv[0],argv[2],NULL};int code=relay_program(2,args);
    TerminalSaved after;assert(terminal_save(&after));
    assert(before.input_flags==after.input_flags && before.output_flags==after.output_flags);
    if(before.input_tty) same_termios(&before.input,&after.input);
    if(before.output_tty) same_termios(&before.output,&after.output);
    for(int fd=0;fd<256;fd++) assert(descriptors[fd]==fcntl(fd,F_GETFD));
    for(size_t i=0;i<8;i++) {
        struct sigaction after_signal;assert(sigaction(watched_signals[i],NULL,&after_signal)==0);
        assert(original[i].sa_handler==after_signal.sa_handler);
    }
    int status;assert(waitpid(-1,&status,WNOHANG)<0 && errno==ECHILD);
    if(!strcmp(probe_kind,"linux-eio")) assert(master_bytes==4096 && master_eio>0);
    else if(strcmp(probe_kind,"none")) assert(injected==1);
    if(!strncmp(probe_kind,"restore-",8)) assert(restore_writes==1);
    return code;
}

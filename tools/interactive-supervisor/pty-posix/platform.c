#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#endif

/* macOS <util.h> 의 forkpty 는 termios·winsize 를 const 없이 받는다. 함수 포인터에 바로 넣으면
   -Werror 로 빌드가 멈춰서(12-24 맥 실물), 두 OS 모두 같은 const 모양으로 감싼다. forkpty 는 두 값을 읽기만 한다. */
static pid_t platform_forkpty(int *master,char *name,const struct termios *term,const struct winsize *size) {
    return forkpty(master,name,(struct termios *)term,(struct winsize *)size);
}

const PlatformOps PLATFORM_DEFAULTS={tcgetattr,tcsetattr,write,platform_forkpty,waitpid};

static int signal_pipe[2]={-1,-1};
static volatile sig_atomic_t signals[NSIG];
static const int watched[]={SIGCHLD,SIGWINCH,SIGTERM,SIGHUP,SIGINT,SIGTSTP,SIGCONT,SIGPIPE};
static struct sigaction original[sizeof watched/sizeof *watched];
static size_t installed;
static bool descriptor(int fd,int flags) {
    int old=fcntl(fd,F_GETFD);
    return old>=0 && fcntl(fd,F_SETFD,old|FD_CLOEXEC)>=0 && (!flags || fcntl(fd,F_SETFL,fcntl(fd,F_GETFL)|flags)>=0);
}
static void signal_handler(int sig) {
    int saved=errno;
    if(sig>0 && sig<NSIG) signals[sig]=1;
    if(signal_pipe[1]>=0) { unsigned char byte=(unsigned char)sig;ssize_t result=write(signal_pipe[1],&byte,1);(void)result; }
    errno=saved;
}
int install_signals(void) {
    if(signal_pipe[0]>=0) return -1;
    if(pipe(signal_pipe)<0) return -1;
    if(!descriptor(signal_pipe[0],O_NONBLOCK) || !descriptor(signal_pipe[1],O_NONBLOCK)) { close_signals();return -1; }
    memset((void *)signals,0,sizeof signals);
    struct sigaction action={0};action.sa_handler=signal_handler;sigemptyset(&action.sa_mask);
    for(size_t i=0;i<sizeof watched/sizeof *watched;i++) {
        if(sigaction(watched[i],&action,&original[i])<0) { close_signals();return -1; }
        installed++;
    }
    return signal_pipe[0];
}
bool take_signal(int sig) {
    if(sig<=0 || sig>=NSIG) return false;
    sigset_t block,old;sigemptyset(&block);sigaddset(&block,sig);
    if(sigprocmask(SIG_BLOCK,&block,&old)<0) return false;
    bool had=signals[sig]!=0;signals[sig]=0;
    if(sigprocmask(SIG_SETMASK,&old,NULL)<0) return false;
    return had;
}
void close_signals(void) {
    while(installed) { installed--;sigaction(watched[installed],&original[installed],NULL); }
    for(size_t i=0;i<2;i++) if(signal_pipe[i]>=0) { close(signal_pipe[i]);signal_pipe[i]=-1; }
}
bool terminal_size(struct winsize *size) {
    memset(size,0,sizeof *size);
    int fd=isatty(0)?0:isatty(1)?1:-1;
    if(fd<0 || ioctl(fd,TIOCGWINSZ,size)<0 || !size->ws_row || !size->ws_col) { size->ws_row=32;size->ws_col=120;return true; }
    return size->ws_row<=1000 && size->ws_col<=1000;
}
bool terminal_save(TerminalSaved *s) { return terminal_save_with(s,&PLATFORM_DEFAULTS); }
bool terminal_save_with(TerminalSaved *s,const PlatformOps *ops) {
    memset(s,0,sizeof *s);s->input_tty=isatty(0);s->output_tty=isatty(1);
    s->input_flags=fcntl(0,F_GETFL);s->output_flags=fcntl(1,F_GETFL);
    if(s->input_flags<0 || s->output_flags<0) return false;
    if(s->input_tty && ops->getattr(0,&s->input)<0) return false;
    if(s->output_tty) {
        struct stat a,c;
        if(fstat(0,&a)<0 || fstat(1,&c)<0) return false;
        s->same_tty=s->input_tty && a.st_dev==c.st_dev && a.st_ino==c.st_ino && a.st_rdev==c.st_rdev;
        if(s->same_tty) s->output=s->input;
        else if(ops->getattr(1,&s->output)<0) return false;
    }
    /* Oversized dimensions are preserved: the loop disables automatic control. */
    (void)terminal_size(&s->size);return true;
}
bool terminal_raw(TerminalSaved *s) { return terminal_raw_with(s,&PLATFORM_DEFAULTS); }
bool terminal_raw_with(TerminalSaved *s,const PlatformOps *ops) {
    if(s->input_tty) {
        struct termios raw=s->input;
        raw.c_iflag&=~(IGNBRK|BRKINT|PARMRK|ISTRIP|INLCR|IGNCR|ICRNL|IXON);
        raw.c_oflag&=~OPOST;raw.c_lflag&=~(ECHO|ECHONL|ICANON|ISIG|IEXTEN);
        raw.c_cflag=(raw.c_cflag&~(CSIZE|PARENB))|CS8;raw.c_cc[VMIN]=1;raw.c_cc[VTIME]=0;
        if(ops->setattr(0,TCSANOW,&raw)<0) return false;
        s->input_changed=true;
    }
    if(s->output_tty && !s->same_tty) {
        struct termios out=s->output;out.c_oflag&=~OPOST;
        if(ops->setattr(1,TCSANOW,&out)<0) return false;
        s->output_changed=true;
    }
    if(fcntl(0,F_SETFL,s->input_flags|O_NONBLOCK)<0) return false;
    s->input_flags_changed=true;
    if(fcntl(1,F_SETFL,s->output_flags|O_NONBLOCK)<0) return false;
    s->output_flags_changed=true;return true;
}
bool restore_terminal(TerminalSaved *s,const unsigned char *reset,size_t length) { return restore_terminal_with(s,reset,length,&PLATFORM_DEFAULTS); }
bool restore_terminal_with(TerminalSaved *s,const unsigned char *reset,size_t length,const PlatformOps *ops) {
    if(s->restored) return true;
    s->restored=true;bool ok=true;
    if(s->output_tty && length) { ssize_t count=ops->write(1,reset,length);if(count<0 || (size_t)count!=length) ok=false; }
    if(s->output_flags_changed && fcntl(1,F_SETFL,s->output_flags)<0) ok=false;
    if(s->input_flags_changed && fcntl(0,F_SETFL,s->input_flags)<0) ok=false;
    if(s->output_changed && ops->setattr(1,TCSANOW,&s->output)<0) ok=false;
    if(s->input_changed && ops->setattr(0,TCSANOW,&s->input)<0) ok=false;
    return ok;
}
static void child_error(int fd,int error) {
    const unsigned char *bytes=(const unsigned char *)&error;size_t sent=0;
    while(sent<sizeof error) { ssize_t count=write(fd,bytes+sent,sizeof error-sent);if(count>0) sent+=(size_t)count;else if(count<0 && errno==EINTR) continue;else break; }
    _exit(125);
}
pid_t spawn_pty(const char *executable,char *const args[],const char *cwd,const struct termios *term,const struct winsize *size,int *master) {
    return spawn_pty_with(executable,args,cwd,term,size,master,&PLATFORM_DEFAULTS);
}
pid_t spawn_pty_with(const char *executable,char *const args[],const char *cwd,const struct termios *term,const struct winsize *size,int *master,const PlatformOps *ops) {
    *master=-1;int errors[2];if(pipe(errors)<0) return -1;
    if(!descriptor(errors[0],0) || !descriptor(errors[1],0)) { close(errors[0]);close(errors[1]);return -1; }
    pid_t pid=ops->forkpty(master,NULL,term,size);
    if(pid<0) { close(errors[0]);close(errors[1]);*master=-1;return -1; }
    if(pid==0) {
        close(errors[0]);
        struct sigaction action={0};action.sa_handler=SIG_DFL;sigemptyset(&action.sa_mask);
        for(size_t i=0;i<sizeof watched/sizeof *watched;i++) if(sigaction(watched[i],&action,NULL)<0) child_error(errors[1],errno);
        sigset_t empty;sigemptyset(&empty);if(sigprocmask(SIG_SETMASK,&empty,NULL)<0) child_error(errors[1],errno);
        long max=sysconf(_SC_OPEN_MAX);if(max<0) child_error(errors[1],errno);
        for(long fd=3;fd<max;fd++) if(fd!=errors[1]) close((int)fd);
        if(chdir(cwd)<0) child_error(errors[1],errno);
        execv(executable,args);child_error(errors[1],errno);
    }
    close(errors[1]);int error=0;size_t got=0;bool failed=false;
    while(got<sizeof error) {
        ssize_t count=read(errors[0],(unsigned char *)&error+got,sizeof error-got);
        if(count>0) got+=(size_t)count;
        else if(count==0) break;
        else if(errno!=EINTR) { failed=true;break; }
    }
    close(errors[0]);
    if(got || failed || !descriptor(*master,O_NONBLOCK)) {
        int saved=got==sizeof error?error:EIO;
        /* Closing the failed setup's master releases its slave; no CLI keys. */
        close(*master);*master=-1;int status;
        while(ops->waitpid(pid,&status,0)<0 && errno==EINTR) {}
        errno=saved;return -1;
    }
    return pid;
}
bool resize_pty(int master,const struct winsize *size) {
    return size->ws_row>=1 && size->ws_col>=1 && size->ws_row<=1000 && size->ws_col<=1000 && ioctl(master,TIOCSWINSZ,size)==0;
}
int reap_child(pid_t pid,int *code) { return reap_child_with(pid,code,&PLATFORM_DEFAULTS); }
int reap_child_with(pid_t pid,int *code,const PlatformOps *ops) {
    int status;pid_t result;
    do result=ops->waitpid(pid,&status,WNOHANG);while(result<0 && errno==EINTR);
    if(result<0) return -1;
    if(!result) return 0;
    if(WIFEXITED(status)) *code=WEXITSTATUS(status);
    else if(WIFSIGNALED(status)) *code=128+WTERMSIG(status);
    else return 0;
    return 1;
}
OwnerLife owner_alive(pid_t pid) {
    if(pid<=0) return OWNER_UNKNOWN;
    if(kill(pid,0)==0 || errno==EPERM) return OWNER_ALIVE;
    return errno==ESRCH?OWNER_DEAD:OWNER_UNKNOWN;
}
uint64_t platform_monotonic_ms(void) {
    struct timespec now;if(clock_gettime(CLOCK_MONOTONIC,&now)<0 || now.tv_sec<0) return 0;
    return (uint64_t)now.tv_sec*1000+(unsigned long)now.tv_nsec/1000000;
}
bool peer_same_uid(int socket) {
#if defined(__APPLE__)
    uid_t uid;gid_t gid;
    return getpeereid(socket,&uid,&gid)==0 && uid==geteuid();
#else
    struct ucred peer;socklen_t length=sizeof peer;
    return getsockopt(socket,SOL_SOCKET,SO_PEERCRED,&peer,&length)==0 && length==sizeof peer && peer.uid==geteuid();
#endif
}

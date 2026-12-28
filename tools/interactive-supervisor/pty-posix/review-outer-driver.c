/* A real external TTY and job-control observer; no terminal API is mocked. */
#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>
static volatile sig_atomic_t cleanup_signal;
static void cleanup_note(int sig) { cleanup_signal=sig; }
static bool same_terminal(const struct termios *a,const struct termios *b) {
    return a->c_iflag==b->c_iflag && a->c_oflag==b->c_oflag && a->c_cflag==b->c_cflag && a->c_lflag==b->c_lflag &&
        !memcmp(a->c_cc,b->c_cc,sizeof a->c_cc) && cfgetispeed(a)==cfgetispeed(b) && cfgetospeed(a)==cfgetospeed(b);
}
static bool is_raw(const struct termios *t) { return !(t->c_lflag&(ECHO|ICANON|ISIG|IEXTEN)) && !(t->c_oflag&OPOST); }
static bool save(int dir,const char *name,const char *text) {
    Json *value=json_parse((const unsigned char *)text,strlen(text));bool ok=value && save_atomic(dir,name,value);json_free(value);return ok;
}
static bool copy_output(int master,bool *read_any) {
    *read_any=false;
    for(;;) {
        unsigned char bytes[8192];ssize_t count=read(master,bytes,sizeof bytes);
        if(count>0) {
            *read_any=true;size_t offset=0;
            while(offset<(size_t)count) { ssize_t n=write(1,bytes+offset,(size_t)count-offset);if(n>0) offset+=(size_t)n;else if(n<0 && errno==EINTR) continue;else return false; }
        } else if(count==0 || (count<0 && (errno==EAGAIN || errno==EWOULDBLOCK || errno==EIO))) return true;
        else if(errno!=EINTR) return false;
    }
}
int main(int argc,char **argv) {
    if(argc!=5 || chdir(argv[3])<0) return 125;
    int dir=open(".",O_RDONLY|O_DIRECTORY|O_CLOEXEC);if(dir<0) return 125;
    Snapshot launch={0};if(read_json_snapshot(dir,"launch.json",&launch)!=SNAP_OK) return 125;
    Json *manager=(Json *)json_get(json_get(launch.value,"remote_control"),"manager_pid");
    if(!manager || manager->kind!=J_NUMBER) return 125;
    manager->number=(uint64_t)getpid();if(!save_atomic(dir,"launch.json",launch.value)) return 125;snapshot_free(&launch);
    if(!save(dir,"native-outer-gate.json","{\"gate\":true}")) return 125;
    struct sigaction action={0};action.sa_handler=cleanup_note;sigemptyset(&action.sa_mask);
    if(sigaction(SIGTERM,&action,NULL)<0 || sigaction(SIGHUP,&action,NULL)<0 || sigaction(SIGINT,&action,NULL)<0) return 125;
    char *args[]={argv[1],argv[2],argv[3],argv[4],NULL};struct winsize size={.ws_row=32,.ws_col=120};int master=-1;
    pid_t child=spawn_pty(argv[1],args,argv[3],NULL,&size,&master);if(child<0) return 125;
    struct termios original;
    if(tcgetattr(master,&original)<0) { kill(child,SIGKILL);waitpid(child,NULL,0);return 125; }
    char pid[64];int length=snprintf(pid,sizeof pid,"%ld",(long)child),pidfd=open("native-relay-parent.pid",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    if(pidfd<0 || write(pidfd,pid,(size_t)length)!=length || close(pidfd)<0 || !save(dir,"native-outer-release.json","{\"release\":true}")) return 125;
    uint64_t until=platform_monotonic_ms()+30000,ended_at=0,last_resize=0,quiet_at=0;bool raw_seen=false,resumed=false,stop_restored=false,final_restored=false,sent_cleanup=false;
    unsigned stops=0,continues=0,continue_sent=0;int code=125;char last_state[384]={0};
    for(;;) {
        uint64_t now=platform_monotonic_ms();if(now>=until) { kill(child,SIGKILL);waitpid(child,NULL,0);return 125; }
        if(cleanup_signal && !sent_cleanup) { sent_cleanup=true;kill(child,cleanup_signal); }
        bool output=false;if(!copy_output(master,&output)) return 125;
        if(!ended_at) {
            int status;pid_t result=waitpid(child,&status,WNOHANG|WUNTRACED|WCONTINUED);
            if(result==child) {
                if(WIFSTOPPED(status)) {
                    struct termios current;stops++;stop_restored=tcgetattr(master,&current)==0 && same_terminal(&original,&current);
                    if(kill(child,SIGCONT)<0) return 125;
                    continue_sent++;
                } else if(WIFCONTINUED(status)) continues++;
                else if(WIFEXITED(status) || WIFSIGNALED(status)) { code=WIFEXITED(status)?WEXITSTATUS(status):128+WTERMSIG(status);ended_at=now;quiet_at=now; }
            } else if(result<0 && errno!=EINTR) return 125;
        }
        struct termios current;
        if(tcgetattr(master,&current)==0) {
            if(is_raw(&current)) { raw_seen=true;if(continue_sent) resumed=true; }
            if(ended_at) final_restored=same_terminal(&original,&current);
        }
        if(!ended_at) {
            Snapshot resize={0};
            if(read_json_snapshot(dir,"native-outer-size.json",&resize)==SNAP_OK) {
                const Json *id=json_get(resize.value,"id"),*rows=json_get(resize.value,"rows"),*cols=json_get(resize.value,"cols");
                if(id && rows && cols && id->kind==J_NUMBER && rows->kind==J_NUMBER && cols->kind==J_NUMBER && id->number!=last_resize) {
                    if(!rows->number || rows->number>1000 || !cols->number || cols->number>1000) return 125;
                    size.ws_row=(unsigned short)rows->number;size.ws_col=(unsigned short)cols->number;if(ioctl(master,TIOCSWINSZ,&size)<0) return 125;last_resize=id->number;
                    char text[96];snprintf(text,sizeof text,"{\"id\":%llu}",(unsigned long long)last_resize);if(!save(dir,"native-outer-size-ack.json",text)) return 125;
                }
            }
            snapshot_free(&resize);
        }
        char state[384];snprintf(state,sizeof state,"{\"raw_seen\":%s,\"stops\":%u,\"continues\":%u,\"continue_sent\":%u,\"stop_restored\":%s,\"resumed\":%s,\"ended\":%s,\"final_restored\":%s,\"code\":%d}",
            raw_seen?"true":"false",stops,continues,continue_sent,stop_restored?"true":"false",resumed?"true":"false",ended_at?"true":"false",final_restored?"true":"false",code);
        if(strcmp(last_state,state)) { if(!save(dir,"native-outer-state.json",state)) return 125;snprintf(last_state,sizeof last_state,"%s",state); }
        if(ended_at) {
            if(output) quiet_at=now;
            if(now-quiet_at>=25) { close(master);close(dir);return code; }
            struct timespec pause={.tv_nsec=2000000};nanosleep(&pause,NULL);
        } else { struct pollfd ready={.fd=master,.events=POLLIN};if(poll(&ready,1,2)<0 && errno!=EINTR) return 125; }
    }
}

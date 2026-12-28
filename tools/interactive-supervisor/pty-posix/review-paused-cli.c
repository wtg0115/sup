/* Real raw PTY fixture: no stdin read at all until explicit resume/signal. */
#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static volatile sig_atomic_t signals[NSIG],dirty,ending;
static void signal_note(int sig) {
    if(sig>0 && sig<NSIG) signals[sig]++;
    if((sig==SIGTERM || sig==SIGHUP || sig==SIGINT) && !ending) ending=sig;
    dirty=1;
}
static bool write_all(int fd,const unsigned char *bytes,size_t length) {
    size_t offset=0;while(offset<length) { ssize_t n=write(fd,bytes+offset,length-offset);if(n>0) offset+=(size_t)n;else if(n<0 && errno==EINTR) continue;else return false; }return true;
}
static bool publish_text(int dir,const char *name,const char *text) {
    Json *value=json_parse((const unsigned char *)text,strlen(text));bool ok=value && save_atomic(dir,name,value);json_free(value);return ok;
}
static bool signal_save(int dir,size_t received) {
    char text[512];snprintf(text,sizeof text,"{\"TERM\":%d,\"HUP\":%d,\"INT\":%d,\"WINCH\":%d,\"CONT\":%d,\"received\":%zu}",
        (int)signals[SIGTERM],(int)signals[SIGHUP],(int)signals[SIGINT],(int)signals[SIGWINCH],(int)signals[SIGCONT],received);
    return publish_text(dir,"native-child-signals.json",text);
}
static uint64_t count_file(int dir,const char *name) {
    Snapshot snapshot={0};uint64_t count=0;
    if(read_json_snapshot(dir,name,&snapshot)==SNAP_OK) { const Json *n=json_get(snapshot.value,"count");if(n && n->kind==J_NUMBER) count=n->number; }
    snapshot_free(&snapshot);return count;
}
int main(void) {
    int dir=open(".",O_RDONLY|O_DIRECTORY|O_CLOEXEC),record=open("native-input.bin",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);if(dir<0 || record<0) return 125;
    struct termios terminal;if(tcgetattr(0,&terminal)<0) return 125;cfmakeraw(&terminal);if(tcsetattr(0,TCSANOW,&terminal)<0) return 125;
    int flags=fcntl(0,F_GETFL);if(flags<0 || fcntl(0,F_SETFL,flags|O_NONBLOCK)<0) return 125;
    const int watched[]={SIGTERM,SIGHUP,SIGINT,SIGWINCH,SIGCONT};struct sigaction action={0};action.sa_handler=signal_note;sigemptyset(&action.sa_mask);
    for(size_t i=0;i<sizeof watched/sizeof *watched;i++) if(sigaction(watched[i],&action,NULL)<0) return 125;
    char pid[64];int n=snprintf(pid,sizeof pid,"%ld",(long)getpid()),pidfd=open("native-child-pid.txt",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    if(pidfd<0 || !write_all(pidfd,(const unsigned char *)pid,(size_t)n) || close(pidfd)<0 || !signal_save(dir,0) || !publish_text(dir,"native-paused-ready.json","{\"raw\":true}")) return 125;
    if(!write_all(1,(const unsigned char *)"READY\n",6)) return 125;
    uint64_t deadline=platform_monotonic_ms()+30000,last_id=UINT64_MAX,drain_until=0,target=0;size_t received=0;bool resume=false,resume_acked=false,exit_requested=false;
    while(platform_monotonic_ms()<deadline) {
        Snapshot command={0};
        if(read_json_snapshot(dir,"native-child.json",&command)==SNAP_OK) {
            const Json *id=json_get(command.value,"id");
            if(id && id->kind==J_NUMBER && id->number!=last_id) {
                last_id=id->number;const Json *go=json_get(command.value,"resume"),*leave=json_get(command.value,"exit");
                if(go && go->kind==J_BOOL && go->boolean) resume=true;
                if(leave && leave->kind==J_BOOL && leave->boolean) exit_requested=true;
                char text[128];snprintf(text,sizeof text,"{\"id\":%llu,\"resumed\":%s}",(unsigned long long)last_id,resume?"true":"false");
                if(!publish_text(dir,"native-child-ack.json",text)) return 125;
            }
        }
        snapshot_free(&command);
        if(signals[SIGWINCH] || signals[SIGCONT] || ending) resume=true;
        if(resume && !resume_acked) { if(!publish_text(dir,"native-resume-ack.json","{\"resumed\":true}")) return 125;resume_acked=true; }
        if(ending && !drain_until) { target=count_file(dir,"native-prefill.json")+count_file(dir,"native-auto-confirmed.json");drain_until=platform_monotonic_ms()+1000; }
        if(resume) for(;;) {
            unsigned char bytes[8192];ssize_t count=read(0,bytes,sizeof bytes);
            if(count>0) { if(!write_all(record,bytes,(size_t)count)) return 125;received+=(size_t)count; }
            else if(count<0 && errno==EINTR) continue;
            else if(count<0 && (errno==EAGAIN || errno==EWOULDBLOCK)) break;
            else if(count==0) { exit_requested=true;break; }
            else return 125;
        }
        if(dirty) { dirty=0;if(!signal_save(dir,received)) return 125; }
        if(exit_requested || (ending && (received>=target || platform_monotonic_ms()>=drain_until))) {
            if(!signal_save(dir,received) || (ending && received<target)) return 125;
            if(ending && !write_all(1,(const unsigned char *)"CHILD_SIGNAL_TAIL\n",18)) return 125;
            close(record);close(dir);return 23;
        }
        struct pollfd wait={.fd=resume?0:-1,.events=POLLIN};if(poll(&wait,1,1)<0 && errno!=EINTR) return 125;
    }
    return 124;
}

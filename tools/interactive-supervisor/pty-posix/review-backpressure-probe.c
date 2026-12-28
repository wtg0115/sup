/* Pure syscall observer. Setup fills the real PTY before request admission. */
#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static const char *directory;
static int observer_directory=-1;
static void *relay_memory;
static size_t confirmed;
static unsigned sequence;
static void *observe_calloc(size_t count,size_t size);
static pid_t observe_spawn(const char *executable,char *const args[],const char *cwd,const struct termios *term,const struct winsize *size,int *master);
static ssize_t observe_write(int fd,const void *bytes,size_t length);
static int observe_poll(struct pollfd *fds,nfds_t count,int timeout);
#define calloc observe_calloc
#define spawn_pty observe_spawn
#define write observe_write
#define poll observe_poll
#define main relay_program
#include "main.c"
#undef main
#undef poll
#undef write
#undef spawn_pty
#undef calloc
static void *observe_calloc(size_t count,size_t size) {
    void *memory=calloc(count,size);if(count==1 && size==sizeof(Relay)) relay_memory=memory;return memory;
}
static void publish(const char *name,const char *text) {
    Json *value=json_parse((const unsigned char *)text,strlen(text));assert(observer_directory>=0 && value && save_atomic(observer_directory,name,value));json_free(value);
}
static bool present(const char *name) {
    char path[4096];snprintf(path,sizeof path,"%s/%s",directory,name);return access(path,F_OK)==0;
}
static pid_t observe_spawn(const char *executable,char *const args[],const char *cwd,const struct termios *term,const struct winsize *size,int *master) {
    pid_t pid=spawn_pty(executable,args,cwd,term,size,master);if(pid<0) return pid;
    uint64_t until=platform_monotonic_ms()+5000;
    while(!present("native-paused-ready.json")) { assert(platform_monotonic_ms()<until);struct timespec pause={.tv_nsec=1000000};nanosleep(&pause,NULL); }
#ifdef REVIEW_SIGNAL_FIXTURE
    if(signal_prefix_mode()) { publish("native-prefill.json","{\"count\":0,\"setup_eagain\":false}");return pid; }
#endif
    assert(fcntl(*master,F_GETFL)&O_NONBLOCK);unsigned char bytes[4096];memset(bytes,'f',sizeof bytes);size_t total=0;
    for(;;) {
        ssize_t n=write(*master,bytes,sizeof bytes);
        if(n>0) { total+=(size_t)n;assert(total<=1048576); }
        else if(n<0 && errno==EINTR) continue;
        else {
            assert(n<0 && (errno==EAGAIN || errno==EWOULDBLOCK));struct pollfd full={.fd=*master,.events=POLLOUT};int ready=poll(&full,1,25);
            if(ready<0 && errno==EINTR) continue;
            assert(ready>=0 && platform_monotonic_ms()<until);
            if(ready>0 && (full.revents&POLLOUT)) continue;
            assert(ready==0);break;
        }
    }
    char text[128];snprintf(text,sizeof text,"{\"count\":%zu,\"setup_eagain\":true}",total);publish("native-prefill.json",text);return pid;
}
static ssize_t observe_write(int fd,const void *bytes,size_t length) {
    Relay *r=relay_memory;bool active=r && r->plan_active && fd==r->master;size_t amount=length;
#ifdef REVIEW_SIGNAL_FIXTURE
    amount=signal_write_length(length,active);
#endif
    ssize_t n=write(fd,bytes,amount);int saved=errno;
    if(active) {
        bool after=false;
#ifdef REVIEW_SIGNAL_FIXTURE
        after=signal_seen;
#endif
        char path[4096];snprintf(path,sizeof path,"%s/native-auto-writes.ndjson",directory);FILE *file=fopen(path,"a");assert(file);
        fprintf(file,"{\"requested\":%zu,\"written\":%ld,\"errno\":%d,\"after_signal\":%s}\n",length,(long)n,n<0?saved:0,after?"true":"false");assert(fclose(file)==0);
        if(n>0) { confirmed+=(size_t)n;char text[96];snprintf(text,sizeof text,"{\"count\":%zu}",confirmed);publish("native-auto-confirmed.json",text); }
#ifdef REVIEW_SIGNAL_FIXTURE
        signal_after_write(n);
#endif
    }
    errno=saved;return n;
}
static int observe_poll(struct pollfd *fds,nfds_t count,int timeout) {
    Relay *r=relay_memory;bool active=r && r->plan_active && count==4 && fds[0].fd==r->master && (fds[0].events&POLLOUT);unsigned current=0;
    if(active) { current=++sequence;char text[128];snprintf(text,sizeof text,"{\"waiting\":true,\"sequence\":%u}",current);publish("native-poll-wait.json",text); }
    int result=poll(fds,count,timeout),saved=errno;
    if(active) {
#ifdef REVIEW_SIGNAL_FIXTURE
        signal_after_poll(result,saved,fds[1].revents);
#endif
        char path[4096];snprintf(path,sizeof path,"%s/native-auto-polls.ndjson",directory);FILE *file=fopen(path,"a");assert(file);
        fprintf(file,"{\"sequence\":%u,\"timeout\":%d,\"ready\":%d,\"errno\":%d,\"master_out\":%s,\"signal_ready\":%s,\"child_resumed\":%s}\n",current,timeout,result,result<0?saved:0,
            fds[0].revents&POLLOUT?"true":"false",fds[1].revents&POLLIN?"true":"false",present("native-resume-ack.json")?"true":"false");assert(fclose(file)==0);
        char text[128];snprintf(text,sizeof text,"{\"waiting\":false,\"sequence\":%u}",current);publish("native-poll-wait.json",text);
    }
    errno=saved;return result;
}
#ifndef REVIEW_BACKPRESSURE_NO_MAIN
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    directory=argv[2];observer_directory=open(directory,O_RDONLY|O_DIRECTORY|O_CLOEXEC);if(observer_directory<0) return 125;
    char *args[]={argv[0],argv[3],NULL};int code=relay_program(2,args);close(observer_directory);return code;
}
#endif

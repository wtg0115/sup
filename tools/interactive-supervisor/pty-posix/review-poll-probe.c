/* Observe the real idle poll timeout; never fabricate readiness or timeouts. */
#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static const char *directory,*kind;
static void *relay_memory;
static bool gated;
static void *idle_calloc(size_t count,size_t size);
static int idle_poll(struct pollfd *fds,nfds_t count,int timeout);
static ssize_t idle_read(int fd,void *bytes,size_t length);
static int idle_clock(clockid_t id,struct timespec *time) {
    char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",directory);FILE *file=fopen(path,"r");
    unsigned long long wall=10000,mono=10000;if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t now=id==CLOCK_REALTIME?wall:mono;time->tv_sec=(time_t)(now/1000);time->tv_nsec=(long)(now%1000)*1000000;return 0;
}
#define clock_gettime idle_clock
#define calloc idle_calloc
#define poll idle_poll
#define read idle_read
#define main relay_program
#include "main.c"
#undef main
#undef read
#undef poll
#undef calloc
#undef clock_gettime
static void *idle_calloc(size_t count,size_t size) {
    void *memory=calloc(count,size);if(count==1 && size==sizeof(Relay)) relay_memory=memory;return memory;
}
static ssize_t idle_read(int fd,void *bytes,size_t length) {
    Relay *r=relay_memory;bool pc=!strcmp(kind,"PC-read-expiry"),lock=!strcmp(kind,"lock-read-expiry");char path[4096];
    snprintf(path,sizeof path,"%s/native-input-arm",directory);
    if(fd==0 && r && !gated && ((pc && r->state.pc_blocked) || (lock && r->state.locked)) && access(path,F_OK)==0) {
        gated=true;snprintf(path,sizeof path,"%s/native-input-after-check",directory);FILE *file=fopen(path,"w");assert(file);assert(fputs("1",file)>=0);assert(fclose(file)==0);
        uint64_t until=platform_monotonic_ms()+1000;snprintf(path,sizeof path,"%s/native-input-release",directory);
        while(access(path,F_OK)!=0) { assert(platform_monotonic_ms()<until);struct timespec pause={.tv_nsec=1000000};nanosleep(&pause,NULL); }
    }
    return read(fd,bytes,length);
}
static int idle_poll(struct pollfd *fds,nfds_t count,int timeout) {
    Relay *r=relay_memory;int saved=errno;
    if(r && count==5) {
        char path[4096];snprintf(path,sizeof path,"%s/native-idle-poll.ndjson",directory);FILE *file=fopen(path,"a");assert(file);
        fprintf(file,"{\"timeout\":%d,\"mono\":%llu,\"wall\":%llu,\"locked\":%s,\"lock_deadline\":%llu,\"pc\":%s,\"pc_deadline\":%llu,\"remote_valid\":%s,\"ipc_deadline\":%llu,\"alive\":%s,\"queued\":%zu,\"epoch\":%llu,\"pc_keyboard_drops\":%llu,\"lock_keyboard_drops\":%llu}\n",timeout,
            (unsigned long long)r->state.mono,(unsigned long long)r->state.now,r->state.locked?"true":"false",(unsigned long long)r->state.lock_deadline,
            r->state.pc_blocked?"true":"false",(unsigned long long)r->lease.deadline,r->state.remote_valid?"true":"false",(unsigned long long)(r->ipc.client>=0?r->ipc.deadline:0),r->state.alive?"true":"false",r->output.length,
            (unsigned long long)r->state.epoch,(unsigned long long)r->pc_dropped[K_KEYBOARD],(unsigned long long)r->lock_dropped[K_KEYBOARD]);
        assert(fclose(file)==0);
    }
    errno=saved;return poll(fds,count,timeout);
}
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    kind=argv[1];directory=argv[2];char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}

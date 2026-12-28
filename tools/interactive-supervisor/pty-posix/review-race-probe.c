/* Test-only events inserted after the transaction's pre-drain checks. */
#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>
static const char *kind,*directory;
static void *relay_memory;
static bool injected,prefix,drained,slowed;
static void *race_calloc(size_t count,size_t size);
static ssize_t race_read(int fd,void *bytes,size_t length);
static ssize_t race_write(int fd,const void *bytes,size_t length);
static void race_modes(ModeTracker *tracker,const unsigned char *bytes,size_t length);
static bool race_file(int dir,const char *name,const FileStamp *stamp);
static int race_clock(clockid_t id,struct timespec *time) {
    char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",directory);FILE *file=fopen(path,"r");
    unsigned long long wall=10000,mono=10000;if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t now=id==CLOCK_REALTIME?wall:mono;time->tv_sec=(time_t)(now/1000);time->tv_nsec=(long)(now%1000)*1000000;return 0;
}
#define clock_gettime race_clock
#define calloc race_calloc
#define read race_read
#define write race_write
#define mode_track race_modes
#define file_unchanged race_file
#define main relay_program
#include "main.c"
#undef main
#undef file_unchanged
#undef mode_track
#undef write
#undef read
#undef calloc
#undef clock_gettime
static void *race_calloc(size_t count,size_t size) {
    void *memory=calloc(count,size);if(count==1 && size==sizeof(Relay)) relay_memory=memory;return memory;
}
static void marker(const char *name,const char *value) {
    char path[4096];snprintf(path,sizeof path,"%s/%s",directory,name);FILE *file=fopen(path,"w");assert(file);assert(fputs(value,file)>=0);assert(fclose(file)==0);
}
static void slow_io(void) {
    slowed=true;uint64_t start=platform_monotonic_ms(),now=start;
    while(now-start<2100) {
        uint64_t left=2100-(now-start);struct timespec pause={.tv_sec=(time_t)(left/1000),.tv_nsec=(long)(left%1000)*1000000};nanosleep(&pause,NULL);now=platform_monotonic_ms();
    }
    char text[128];snprintf(text,sizeof text,"{\"elapsed_ms\":%llu}",(unsigned long long)(now-start));marker("native-slow-io.json",text);
}
static bool race_file(int dir,const char *name,const FileStamp *stamp) {
    bool ok=file_unchanged(dir,name,stamp);Relay *r=relay_memory;
    if(r && r->plan_active && drained && !slowed && !strcmp(kind,"slow-file-io") && !strcmp(name,"lock.json")) slow_io();
    return ok;
}
static void advance(uint64_t delta) {
    struct timespec wall,mono;race_clock(CLOCK_REALTIME,&wall);race_clock(CLOCK_MONOTONIC,&mono);
    uint64_t w=(uint64_t)wall.tv_sec*1000+(unsigned long)wall.tv_nsec/1000000+delta;
    uint64_t m=(uint64_t)mono.tv_sec*1000+(unsigned long)mono.tv_nsec/1000000+delta;
    char text[128];snprintf(text,sizeof text,"%llu %llu",(unsigned long long)w,(unsigned long long)m);marker("native-clock.txt",text);
}
static void replace_null(Relay *r,const char *name) {
    Json *null=json_parse((const unsigned char *)"null",4);assert(null && save_atomic(r->directory,name,null));json_free(null);
}
static void wait_file(const char *name,const char *fragment) {
    uint64_t deadline=platform_monotonic_ms()+1000;char path[4096];snprintf(path,sizeof path,"%s/%s",directory,name);
    for(;;) {
        char text[256]={0};FILE *file=fopen(path,"r");if(file) { size_t n=fread(text,1,sizeof text-1,file);text[n]=0;fclose(file);if(!fragment || strstr(text,fragment)) return; }
        assert(platform_monotonic_ms()<deadline);struct timespec pause={.tv_nsec=1000000};nanosleep(&pause,NULL);
    }
}
static ssize_t race_read(int fd,void *bytes,size_t length) {
    Relay *r=relay_memory;bool kitty=!strcmp(kind,"kitty-overflow"),child=!strcmp(kind,"late-child");
    if(r && r->plan_active && fd==r->master) drained=true;
    bool target=r && r->plan_active && !injected && (!strncmp(kind,"late-",5) || kitty) && (child?fd==0:fd==r->master) && (!kitty || prefix);
    if(target) {
        injected=true;marker("native-injection.json","{\"injected\":true}");
        if(!strcmp(kind,"late-hook") || !strcmp(kind,"late-turn")) marker("hooks.ndjson",!strcmp(kind,"late-hook")?"{\"event\":\"PermissionRequest\",\"at\":\"2026-11-18T00:00:00.000Z\"}\n":"{\"event\":\"UserPromptSubmit\",\"at\":\"2026-11-18T00:00:00.000Z\"}\n");
        else if(!strcmp(kind,"late-policy")) replace_null(r,"approval-state.json");
        else if(!strcmp(kind,"late-launch")) replace_null(r,"launch.json");
        else if(!strcmp(kind,"late-request")) { Snapshot request;assert(read_json_snapshot(r->directory,"approve-request.json",&request)==SNAP_OK);assert(save_atomic(r->directory,"approve-request.json",request.value));snapshot_free(&request); }
        else if(!strcmp(kind,"late-wire-expiry")) advance(1401);
        else if(!strcmp(kind,"late-pc-expiry") || !strcmp(kind,"late-lock-expiry")) advance(101);
        else if(!strcmp(kind,"late-policy-expiry")) advance(2);
        else if(!strcmp(kind,"late-pending")) { marker("native-after-guard","1");wait_file("native-after-guard-release",NULL); }
        else if(!strcmp(kind,"late-signal")) assert(raise(SIGWINCH)==0);
        else if(child) {
            assert(kill(r->child,SIGTERM)==0);siginfo_t info;int result;do result=waitid(P_PID,(id_t)r->child,&info,WEXITED|WNOWAIT);while(result<0 && errno==EINTR);assert(result==0 && info.si_pid==r->child);
        } else if(kitty) { marker("native-child.json","{\"id\":9998,\"kitty_pushes\":1}");wait_file("native-child-ack.json","9998"); }
    }
    return read(fd,bytes,length);
}
static ssize_t race_write(int fd,const void *bytes,size_t length) {
    Relay *r=relay_memory;bool master=r && r->plan_active && fd==r->master;
    ssize_t count=master && !strcmp(kind,"kitty-overflow") && !prefix?write(fd,bytes,1):write(fd,bytes,length);int saved=errno;
    if(master && count>0 && !slowed && !strcmp(kind,"slow-master-io")) slow_io();
    if(master) {
        if(count>0) prefix=true;
        char path[4096];snprintf(path,sizeof path,"%s/native-plan-writes.ndjson",directory);FILE *file=fopen(path,"a");assert(file);
        fprintf(file,"{\"requested\":%zu,\"written\":%ld}\n",length,(long)count);fclose(file);
    }
    errno=saved;return count;
}
static void race_modes(ModeTracker *tracker,const unsigned char *bytes,size_t length) {
    mode_track(tracker,bytes,length);char text[160];snprintf(text,sizeof text,"{\"depth\":%u,\"fault\":%s}",tracker->kitty_depth[0],tracker->fault?"true":"false");marker("native-mode.json",text);
}
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    kind=argv[1];directory=argv[2];char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}

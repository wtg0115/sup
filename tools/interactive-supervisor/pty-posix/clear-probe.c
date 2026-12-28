/* Test executable only. Production main has no fault switches or fixture paths. */
#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>

static const char *probe_kind,*probe_directory;
static unsigned injected;
static int probe_clock(clockid_t clock,struct timespec *time) {
    if(strcmp(probe_kind,"clock")) return clock_gettime(clock,time);
    char path[4096];snprintf(path,sizeof path,"%s/clear-clock.txt",probe_directory);
    FILE *file=fopen(path,"r");unsigned long long value=10000;
    if(file) { if(fscanf(file,"%llu",&value)!=1) value=10000;fclose(file); }
    time->tv_sec=(time_t)(value/1000);time->tv_nsec=(long)(value%1000)*1000000;return 0;
}
static ssize_t probe_write(int fd,const void *bytes,size_t length) {
    if(fd>2 && isatty(fd) && injected && !strcmp(probe_kind,"partial")) { errno=EIO;return -1; }
    if(fd>2 && isatty(fd) && length>=2 && ((const unsigned char *)bytes)[0]==5 && !injected) {
        if(!strcmp(probe_kind,"partial")) { injected++;return write(fd,bytes,2); }
        if(!strcmp(probe_kind,"error")) { injected++;errno=EIO;return -1; }
        if(!strcmp(probe_kind,"zero")) { injected++;return 0; }
        if(!strcmp(probe_kind,"eintr") || !strcmp(probe_kind,"eagain")) {
            injected++;errno=!strcmp(probe_kind,"eintr")?EINTR:EAGAIN;return -1;
        }
        if(!strcmp(probe_kind,"eagain-release")) {
            injected++;
            char path[4096];snprintf(path,sizeof path,"%s/lock.json",probe_directory);
            FILE *file=fopen(path,"w");
            if(file) { fputs("{\"id\":\"L\",\"nonce\":\"N\",\"release\":true}",file);fclose(file); }
            errno=EAGAIN;return -1;
        }
    }
    return write(fd,bytes,length);
}
static bool probe_snapshot(int directory,const char *name,const Snapshot *snapshot) {
    if(!strcmp(name,"clear-request.json") && !injected) {
        if(!strcmp(probe_kind,"replace-request")) {
            injected++;
            int fd=openat(directory,"clear-request.json",O_WRONLY|O_TRUNC|O_NOFOLLOW);
            if(fd>=0) { const char value[]="{}";ssize_t ignored=write(fd,value,sizeof value-1);(void)ignored;close(fd); }
        }
        if(!strcmp(probe_kind,"replace-lock")) {
            injected++;int fd=openat(directory,"lock.json",O_WRONLY|O_TRUNC|O_NOFOLLOW);
            if(fd>=0) { const char value[]="{\"id\":\"L\",\"nonce\":\"N\",\"release\":true}";ssize_t ignored=write(fd,value,sizeof value-1);(void)ignored;close(fd); }
        }
        if(!strcmp(probe_kind,"child-exit")) {
            injected++;
            /* Child pid is read from the fixture's ready-time identity file. */
            char path[4096];snprintf(path,sizeof path,"%s/clear-child-pid.txt",probe_directory);
            FILE *file=fopen(path,"r");int child=0;
            if(file) { if(fscanf(file,"%d",&child)!=1) child=0;fclose(file); }
            if(child>0) { kill(child,SIGTERM);siginfo_t info;while(waitid(P_PID,(id_t)child,&info,WEXITED|WNOWAIT)<0 && errno==EINTR) {} }
        }
    }
    return snapshot_unchanged(directory,name,snapshot);
}
#define clock_gettime probe_clock
#define write probe_write
#define snapshot_unchanged probe_snapshot
#define main relay_program
#include "main.c"
#undef main
#undef snapshot_unchanged
#undef write
#undef clock_gettime
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    probe_kind=argv[1];probe_directory=argv[2];char *args[]={argv[0],argv[3],NULL};
    return relay_program(2,args);
}

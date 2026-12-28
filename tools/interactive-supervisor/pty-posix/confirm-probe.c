/* Faults and final-boundary gates exist only in this test executable. */
#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/wait.h>
static const char *probe_kind,*probe_directory;
static bool exited,injected,gated;
static int probe_clock(clockid_t id,struct timespec *time) {
    char path[4096];snprintf(path,sizeof path,"%s/native-clock.txt",probe_directory);
    unsigned long long wall=10000,mono=10000;FILE *file=fopen(path,"r");
    if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t value=id==CLOCK_REALTIME?wall:mono;time->tv_sec=(time_t)(value/1000);time->tv_nsec=(long)(value%1000)*1000000;return 0;
}
static ssize_t probe_write(int fd,const void *bytes,size_t length) {
    bool enter=fd>2 && isatty(fd) && length==1 && *(const unsigned char *)bytes==13;
    if(!enter) return write(fd,bytes,length);
    if(!exited) { exited=true;return write(fd,bytes,length); }
    ssize_t count;
    if(!injected && strncmp(probe_kind,"confirm-",8)==0) {
        injected=true;
        if(!strcmp(probe_kind,"confirm-zero")) count=0;
        else { errno=!strcmp(probe_kind,"confirm-eintr")?EINTR:!strcmp(probe_kind,"confirm-eagain") || !strcmp(probe_kind,"confirm-release")?EAGAIN:EIO;count=-1; }
        if(!strcmp(probe_kind,"confirm-release")) {
            char path[4096];snprintf(path,sizeof path,"%s/lock.json",probe_directory);FILE *file=fopen(path,"w");
            if(file) { fputs("{\"id\":\"L\",\"nonce\":\"N\",\"release\":true}",file);fclose(file); }
        }
    } else count=write(fd,bytes,length);
    int saved=errno;char path[4096];snprintf(path,sizeof path,"%s/confirm-writes.ndjson",probe_directory);FILE *file=fopen(path,"a");
    if(file) { fprintf(file,"{\"count\":%ld}\n",(long)count);fclose(file); }errno=saved;return count;
}
static bool probe_snapshot(int directory,const char *name,const Snapshot *snapshot) {
    if(!strcmp(name,"confirm-request.json") && !gated) {
        gated=true;
        if(!strcmp(probe_kind,"gate")) {
            char path[4096];snprintf(path,sizeof path,"%s/native-gate",probe_directory);FILE *file=fopen(path,"w");if(file) { fputs("1",file);fclose(file); }
            snprintf(path,sizeof path,"%s/native-gate-release",probe_directory);
            for(unsigned i=0;i<4000 && access(path,F_OK);i++) { struct timespec wait={0,1000000};nanosleep(&wait,NULL); }
        }
        if(!strcmp(probe_kind,"child-exit")) {
            char path[4096];snprintf(path,sizeof path,"%s/native-child-pid.txt",probe_directory);FILE *file=fopen(path,"r");int child=0;
            if(file) { if(fscanf(file,"%d",&child)!=1) child=0;fclose(file); }
            if(child>0) { kill(child,SIGTERM);siginfo_t info;while(waitid(P_PID,(id_t)child,&info,WEXITED|WNOWAIT)<0 && errno==EINTR) {} }
        }
    }
    return snapshot_unchanged(directory,name,snapshot);
}
static bool probe_save(int directory,const char *name,const Json *value) {
    if(!strcmp(probe_kind,"receipt-fail") && !strcmp(name,"confirm-receipt.json")) return false;
    return save_atomic(directory,name,value);
}
#define clock_gettime probe_clock
#define write probe_write
#define snapshot_unchanged probe_snapshot
#define save_atomic probe_save
#define main relay_program
#include "main.c"
#undef main
#undef save_atomic
#undef snapshot_unchanged
#undef write
#undef clock_gettime
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    probe_kind=argv[1];probe_directory=argv[2];char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}

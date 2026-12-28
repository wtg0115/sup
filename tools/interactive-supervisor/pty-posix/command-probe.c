/* Test binary only: production main with syscall/clock observation and injection. */
#include "relay.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static const char *probe_kind,*probe_directory;
static unsigned injected;
static uint64_t real_mono(void) {
    struct timespec time;clock_gettime(CLOCK_MONOTONIC,&time);
    return (uint64_t)time.tv_sec*1000+(unsigned long)time.tv_nsec/1000000;
}
static int probe_clock(clockid_t clock,struct timespec *time) {
    if(strcmp(probe_kind,"clock")) return clock_gettime(clock,time);
    char path[4096];snprintf(path,sizeof path,"%s/command-clock.txt",probe_directory);
    FILE *file=fopen(path,"r");unsigned long long wall=10000,mono=10000;
    if(file) { if(fscanf(file,"%llu %llu",&wall,&mono)!=2) wall=mono=10000;fclose(file); }
    uint64_t value=clock==CLOCK_REALTIME?wall:mono;
    time->tv_sec=(time_t)(value/1000);time->tv_nsec=(long)(value%1000)*1000000;return 0;
}
static ssize_t probe_write(int fd,const void *bytes,size_t length) {
    if(fd>2 && isatty(fd) && length==1 && *(const unsigned char *)bytes==13 && !strcmp(probe_kind,"enter-stall")) { errno=EAGAIN;return -1; }
    if(fd>2 && isatty(fd) && injected==1 && !strcmp(probe_kind,"text-partial")) { injected++;errno=EIO;return -1; }
    const unsigned char *data=bytes;
    bool command=fd>2 && isatty(fd) && length && (data[0]=='/' || (length==1 && data[0]==13));
    if(!command) return write(fd,bytes,length);
    bool text=data[0]=='/';ssize_t count;
    if(text && !strcmp(probe_kind,"before-text-delay")) { struct timespec pause={0,40000000};nanosleep(&pause,NULL); }
    if(!injected && text && !strncmp(probe_kind,"text-",5)) {
        injected++;
        if(!strcmp(probe_kind,"text-partial") || !strcmp(probe_kind,"text-continue")) count=write(fd,bytes,2);
        else if(!strcmp(probe_kind,"text-zero")) count=0;
        else { errno=!strcmp(probe_kind,"text-eintr")?EINTR:!strcmp(probe_kind,"text-eagain")?EAGAIN:EIO;count=-1; }
    } else if(!injected && !text && !strncmp(probe_kind,"enter-",6)) {
        injected++;
        if(!strcmp(probe_kind,"enter-zero")) count=0;
        else { errno=!strcmp(probe_kind,"enter-eintr")?EINTR:!strcmp(probe_kind,"enter-eagain")?EAGAIN:EIO;count=-1; }
    } else count=write(fd,bytes,length);
    int saved=errno;char path[4096];snprintf(path,sizeof path,"%s/command-writes.ndjson",probe_directory);
    FILE *file=fopen(path,"a");
    if(file) { fprintf(file,"{\"text\":%s,\"length\":%zu,\"count\":%ld,\"mono\":%llu}\n",text?"true":"false",length,(long)count,(unsigned long long)real_mono());fclose(file); }
    errno=saved;return count;
}
#define clock_gettime probe_clock
#define write probe_write
#define main relay_program
#include "main.c"
#undef main
#undef write
#undef clock_gettime
int main(int argc,char **argv) {
    if(argc!=4) return 125;
    probe_kind=argv[1];probe_directory=argv[2];char *args[]={argv[0],argv[3],NULL};return relay_program(2,args);
}

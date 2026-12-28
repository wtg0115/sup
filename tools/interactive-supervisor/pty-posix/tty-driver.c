#include "relay.h"
#include <assert.h>
#include <errno.h>
#include <fcntl.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/stat.h>
#include <sys/wait.h>
#if defined(__APPLE__)
#include <util.h>
#else
#include <pty.h>
#endif
static const char *fixture_root(void) { const char *value=getenv("SUP_PTY_TEST_ROOT");return value && *value?value:"/tmp/pty-posix"; }
static int fail_getattr(int fd,struct termios *term) { (void)fd;(void)term;errno=EIO;return -1; }
static int fail_setattr(int fd,int action,const struct termios *term) { (void)fd;(void)action;(void)term;errno=EIO;return -1; }
static unsigned failed_writes;
static ssize_t fail_write(int fd,const void *bytes,size_t length) { (void)fd;(void)bytes;(void)length;failed_writes++;errno=EIO;return -1; }
static pid_t fail_forkpty(int *master,char *name,const struct termios *term,const struct winsize *size) { (void)master;(void)name;(void)term;(void)size;errno=EAGAIN;return -1; }
static unsigned interrupted_waits;
static pid_t interrupt_waitpid(pid_t pid,int *status,int flags) { if(!interrupted_waits++) { errno=EINTR;return -1; }return waitpid(pid,status,flags); }
static unsigned queue_writes;
static unsigned char queue_result[32];static size_t queue_result_length;
static ssize_t queue_writer(int fd,const void *bytes,size_t length) {
    (void)fd;queue_writes++;
    if(queue_writes==1 || queue_writes==2) { errno=queue_writes==1?EINTR:EAGAIN;return -1; }
    size_t count=queue_writes==3?2:length;
    assert(queue_result_length+count<=sizeof queue_result);memcpy(queue_result+queue_result_length,bytes,count);queue_result_length+=count;return (ssize_t)count;
}
static void queue_probe(void) {
    unsigned char storage[8];Queue queue={.bytes=storage,.capacity=sizeof storage};
    assert(queue_add(&queue,(const unsigned char *)"abcdef",6));
    assert(!queue_add(&queue,(const unsigned char *)"WXYZ",4) && queue.length==6);
    assert(queue_flush_with(&queue,1,queue_writer) && queue.length==6 && queue_result_length==0);
    assert(queue_flush_with(&queue,1,queue_writer) && queue.length==6 && queue_result_length==0);
    assert(queue_flush_with(&queue,1,queue_writer) && queue.length==4 && queue_result_length==2);
    assert(queue_add(&queue,(const unsigned char *)"1234",4));
    while(queue.length) assert(queue_flush_with(&queue,1,queue_writer));
    assert(queue_result_length==10 && !memcmp(queue_result,"abcdef1234",10));
    assert(queue_add(&queue,(const unsigned char *)"x",1));
    assert(!queue_flush_with(&queue,1,fail_write) && queue.length==1);
    failed_writes=0;
}
static unsigned capture_fault_kind,capture_writes;
static ssize_t capture_writer(int fd,const void *bytes,size_t length) {
    capture_writes++;
    if(!capture_fault_kind && capture_writes==1) { errno=EINTR;return -1; }
    if(capture_fault_kind==1 || (capture_fault_kind==2 && capture_writes>=2) || (capture_fault_kind==3 && capture_writes>=2) || (capture_fault_kind==4 && capture_writes>=3)) { errno=EIO;return -1; }
    if((capture_fault_kind==2 && capture_writes==1) || (capture_fault_kind==4 && capture_writes==2)) length=2;
    return write(fd,bytes,length);
}

static size_t mode_probe(const char *hex,unsigned char *reset,size_t capacity) {
    ModeTracker tracker={0};
    assert(strlen(hex)%2==0);
    for(size_t i=0;i<strlen(hex);i+=2) {
        unsigned number;assert(sscanf(hex+i,"%2x",&number)==1);
        unsigned char byte=(unsigned char)number;mode_track(&tracker,&byte,1);
    }
    size_t length=0;assert(mode_cleanup(&tracker,reset,capacity,&length));return length;
}
static void mode_limits(void) {
    ModeTracker tracker={0};const unsigned char push[]={27,'[','>','1','u'};
    for(unsigned i=0;i<65536;i++) mode_track(&tracker,push,sizeof push);
    assert(tracker.kitty_depth[0]==65536 && !tracker.fault);
    mode_track(&tracker,push,sizeof push);assert(tracker.fault && tracker.kitty_depth[0]==65536);
    unsigned char reset[1024];size_t length=77;
    assert(!mode_cleanup(&tracker,reset,1,&length) && length==0);
    assert(mode_cleanup(&tracker,reset,sizeof reset-1,&length));reset[length]=0;
    assert(strstr((const char *)reset,"\033[<65536u\033[=0u"));
    ModeTracker untouched={0};const unsigned char title[]="\033P\033[=1u\033\\";
    mode_track(&untouched,title,sizeof title-1);assert(!untouched.kitty_set[0] && !untouched.kitty_depth[0]);
}
static int capture_probe(const char *path,const char *kind) {
    int dir=control_directory(path,true);assert(dir>=0);Capture capture;
    if(!strcmp(kind,"--capture-existing")) {
        assert(!capture_open(&capture,dir));close(dir);return 0;
    }
    assert(capture_open(&capture,dir));
    if(!strncmp(kind,"--capture-fault-",16)) {
        capture_fault_kind=(unsigned)strtoul(kind+16,NULL,10);assert(capture_fault_kind<=4);capture_writes=0;
        bool ok=capture_chunk_with(&capture,(const unsigned char *)"abcdef",6,7,24,80,10000,10000,0,capture_writer);
        assert(ok==(capture_fault_kind==0));struct stat ansi,order;assert(fstat(capture.ansi,&ansi)==0 && fstat(capture.order,&order)==0);
        if(capture_fault_kind==0) assert(ansi.st_size==6 && order.st_size>0 && capture_writes==3);
        if(capture_fault_kind==1) assert(!ansi.st_size && !order.st_size && capture_writes==1);
        if(capture_fault_kind==2) assert(ansi.st_size==2 && !order.st_size && capture_writes==2);
        if(capture_fault_kind==3) assert(ansi.st_size==6 && !order.st_size && capture_writes==2);
        if(capture_fault_kind==4) assert(ansi.st_size==6 && order.st_size==2 && capture_writes==3);
    } else if(!strcmp(kind,"--capture-raw")) {
        const unsigned char raw[]={0,255,237,149,156,27,'[','3','1','m',10};
        assert(capture_chunk(&capture,raw,5,7,24,80,10000,10000,0));
        assert(capture_chunk(&capture,raw+5,sizeof raw-5,8,40,100,10001,10001,0));
        assert(capture.end==sizeof raw && capture.last_output_at==10001 && !capture.last_big_output_at);
    } else {
        unsigned char raw[256];memset(raw,'a',sizeof raw);
        assert(capture_chunk(&capture,raw,255,7,24,80,10001,10001,9000));assert(!capture.last_big_output_at);
        assert(capture_chunk(&capture,raw,256,7,24,80,10000,10000,9000));assert(!capture.last_big_output_at);
        assert(capture_chunk(&capture,raw,128,7,24,80,10001,10001,9000));
        assert(capture_chunk(&capture,raw,128,7,24,80,10001,10001,9000));assert(!capture.last_big_output_at);
        assert(capture_chunk(&capture,raw,256,7,24,80,10001,10001,9000));assert(capture.last_big_output_at==10001);
        assert(ftruncate(capture.ansi,0)==0);
        assert(!capture_chunk(&capture,raw,1,7,24,80,10002,10002,9000));
    }
    capture_close(&capture);close(dir);return 0;
}

static void files_probe(const char *path) {
    int dir=control_directory(path,true);assert(dir>=0);
    const char *wire="{\"id\":\"c\",\"nonce\":\"N\",\"lock_id\":\"L\",\"backspaces\":4}";
    Json *value=json_parse((const unsigned char *)wire,strlen(wire));assert(value);
    assert(save_atomic(dir,"clear-request.json",value));
    struct stat st;assert(fstatat(dir,"clear-request.json",&st,AT_SYMLINK_NOFOLLOW)==0 && (st.st_mode&0777)==0600);
    Snapshot snapshot;assert(read_snapshot(dir,"clear-request.json",S_CLEAR,&snapshot)==SNAP_OK);
    assert(snapshot_unchanged(dir,"clear-request.json",&snapshot));
    assert(save_atomic(dir,"clear-request.json",value));
    assert(!snapshot_unchanged(dir,"clear-request.json",&snapshot));snapshot_free(&snapshot);
    assert(mkdirat(dir,"blocked",0700)==0);
    assert(!save_atomic(dir,"blocked",value));
    char temporary[256];snprintf(temporary,sizeof temporary,"blocked.tmp-%ld-3",(long)getpid());
    assert(fstatat(dir,temporary,&st,AT_SYMLINK_NOFOLLOW)<0 && errno==ENOENT);
    assert(symlinkat("clear-request.json",dir,"link.json")==0);
    assert(read_snapshot(dir,"link.json",S_CLEAR,&snapshot)==SNAP_INVALID);
    assert(mkfifoat(dir,"fifo.json",0600)==0);
    assert(read_snapshot(dir,"fifo.json",S_CLEAR,&snapshot)==SNAP_INVALID);
    assert(read_snapshot(dir,"absent.json",S_CLEAR,&snapshot)==SNAP_ABSENT);
    assert(read_snapshot(dir,"../clear-request.json",S_CLEAR,&snapshot)==SNAP_INVALID);
    assert(!save_atomic(dir,"../escape.json",value));
    assert(fchmod(dir,0770)==0);assert(control_directory(path,false)<0);
    assert(fchmod(dir,0700)==0);assert(close(dir)==0);json_free(value);
    puts("files probe passed");
}
static int raw_probe(const char *hex) {
    TerminalSaved saved;assert(terminal_save(&saved));assert(saved.input_tty && saved.output_tty && saved.same_tty);
    PlatformOps ops=PLATFORM_DEFAULTS;TerminalSaved failed;
    ops.getattr=fail_getattr;assert(!terminal_save_with(&failed,&ops));
    ops=PLATFORM_DEFAULTS;ops.setattr=fail_setattr;
    assert(terminal_save(&failed));assert(!terminal_raw_with(&failed,&ops));assert(!failed.input_changed);
    ops=PLATFORM_DEFAULTS;ops.write=fail_write;
    assert(terminal_raw(&failed));
    assert(!restore_terminal_with(&failed,(const unsigned char *)"\033[0m",4,&ops));
    struct termios restored;assert(tcgetattr(0,&restored)==0);
    assert(restored.c_iflag==saved.input.c_iflag && restored.c_oflag==saved.input.c_oflag && restored.c_lflag==saved.input.c_lflag && restored.c_cflag==saved.input.c_cflag && !memcmp(restored.c_cc,saved.input.c_cc,sizeof restored.c_cc));
    assert(failed_writes==1 && restore_terminal_with(&failed,(const unsigned char *)"\033[0m",4,&ops) && failed_writes==1);
    assert(terminal_raw(&saved));
    struct termios current;assert(tcgetattr(0,&current)==0);
    assert(!(current.c_lflag&(ECHO|ICANON|ISIG)) && !(current.c_oflag&OPOST));
    assert(fcntl(0,F_GETFL)&O_NONBLOCK);assert(fcntl(1,F_GETFL)&O_NONBLOCK);
    assert(write(1,"RAW",3)==3);
    unsigned char reset[1024];size_t reset_length;
    if(hex) reset_length=mode_probe(hex,reset,sizeof reset);
    else { memcpy(reset,"\033[0m",4);reset_length=4; }
    assert(restore_terminal(&saved,reset,reset_length));
    assert(tcgetattr(0,&current)==0);
    assert(current.c_iflag==saved.input.c_iflag && current.c_oflag==saved.input.c_oflag && current.c_lflag==saved.input.c_lflag && current.c_cflag==saved.input.c_cflag);
    assert(!memcmp(current.c_cc,saved.input.c_cc,sizeof current.c_cc));
    assert(fcntl(0,F_GETFL)==saved.input_flags && fcntl(1,F_GETFL)==saved.output_flags);
    assert(restore_terminal(&saved,reset,reset_length));
    puts("RESTORED");return 0;
}
static int terminal_probe(const char *self,const char *hex) {
    struct winsize size={.ws_row=5,.ws_col=20};int master;
    char *args[]={(char *)self,"--raw-probe",(char *)hex,NULL};
    pid_t pid=spawn_pty(self,args,fixture_root(),NULL,&size,&master);assert(pid>0);
    unsigned char bytes[1024];size_t length=0;int code=-1;
    for(int i=0;i<70;i++) {
        struct pollfd fd={.fd=master,.events=POLLIN};assert(poll(&fd,1,100)>=0);
        ssize_t count=read(master,bytes+length,sizeof bytes-length);
        if(count>0) length+=(size_t)count;
        int reaped=reap_child(pid,&code);assert(reaped>=0);
        if(reaped) {
            for(;;) { count=read(master,bytes+length,sizeof bytes-length);if(count<=0) break;length+=(size_t)count; }
            break;
        }
    }
    assert(code==0);close(master);assert(write(1,bytes,length)==(ssize_t)length);return 0;
}
static int outer_relay(const char *executable,const char *launch,unsigned cols,unsigned rows) {
    struct winsize size={.ws_row=(unsigned short)rows,.ws_col=(unsigned short)cols};int master;
    char *args[]={(char *)executable,(char *)launch,NULL};
    pid_t pid=spawn_pty(executable,args,fixture_root(),NULL,&size,&master);assert(pid>0);
    struct termios before,after;assert(tcgetattr(master,&before)==0);
    unsigned char bytes[8192];size_t length=0;int code=-1;
    for(int tick=0;tick<70;tick++) {
        struct pollfd fd={.fd=master,.events=POLLIN};assert(poll(&fd,1,100)>=0);
        ssize_t count=read(master,bytes+length,sizeof bytes-length);
        if(count>0) length+=(size_t)count;
        int reaped=reap_child(pid,&code);assert(reaped>=0);
        if(reaped) {
            for(;;) { count=read(master,bytes+length,sizeof bytes-length);if(count<=0) break;length+=(size_t)count; }
            break;
        }
    }
    assert(code==23);assert(tcgetattr(master,&after)==0);
    assert(before.c_iflag==after.c_iflag && before.c_oflag==after.c_oflag && before.c_cflag==after.c_cflag && before.c_lflag==after.c_lflag && !memcmp(before.c_cc,after.c_cc,sizeof before.c_cc));
    close(master);assert(write(1,bytes,length)==(ssize_t)length);return 0;
}
static void terminal_equal(int fd,const struct termios *before,int flags) {
    struct termios after;assert(tcgetattr(fd,&after)==0);
    assert(before->c_iflag==after.c_iflag && before->c_oflag==after.c_oflag &&
        before->c_cflag==after.c_cflag && before->c_lflag==after.c_lflag &&
        cfgetispeed(before)==cfgetispeed(&after) && cfgetospeed(before)==cfgetospeed(&after) &&
        !memcmp(before->c_cc,after.c_cc,sizeof before->c_cc));
    assert(fcntl(fd,F_GETFL)==flags);
}
static int outer_restore(const char *exe,const char *launch,const char *kind,bool split,int expected,int send_signal) {
    int in_master,in_slave,out_master,out_slave;
    struct winsize size={.ws_row=24,.ws_col=80};
    assert(openpty(&in_master,&in_slave,NULL,NULL,&size)==0);
    if(split) assert(openpty(&out_master,&out_slave,NULL,NULL,&size)==0);
    else { out_master=in_master;out_slave=in_slave; }
    struct termios in_before,out_before;assert(tcgetattr(in_slave,&in_before)==0 && tcgetattr(out_slave,&out_before)==0);
    int in_flags=fcntl(in_slave,F_GETFL),out_flags=fcntl(out_slave,F_GETFL);assert(in_flags>=0 && out_flags>=0);
    pid_t pid=fork();assert(pid>=0);
    if(!pid) {
        assert(setsid()>0 && ioctl(in_slave,TIOCSCTTY,0)==0);
        assert(dup2(in_slave,0)==0 && dup2(out_slave,1)==1);
        close(in_master);close(in_slave);if(split) { close(out_master);close(out_slave); }
        char *plain[]={(char *)exe,(char *)launch,NULL};
        char *injected[]={(char *)exe,(char *)kind,(char *)launch,NULL};
        execv(exe,!strcmp(kind,"production")?plain:injected);_exit(125);
    }
    assert(fcntl(out_master,F_SETFL,fcntl(out_master,F_GETFL)|O_NONBLOCK)==0);
    unsigned char bytes[16384];size_t length=0;bool reaped=false,sent=false;
    for(int tick=0;tick<800;tick++) {
        struct pollfd fd={.fd=out_master,.events=POLLIN};int ready=poll(&fd,1,10);assert(ready>=0 || errno==EINTR);
        ssize_t count=read(out_master,bytes+length,sizeof bytes-length-1);
        if(count>0) length+=(size_t)count;
        bytes[length]=0;
        if(send_signal && !sent && strstr((const char *)bytes,"READY")) { assert(kill(pid,send_signal)==0);sent=true; }
        int status;pid_t result=waitpid(pid,&status,WNOHANG);assert(result>=0 || errno==EINTR);
        if(result==pid) { assert(WIFEXITED(status) && WEXITSTATUS(status)==expected);reaped=true;break; }
    }
    assert(reaped && (!send_signal || sent));
    for(;;) { ssize_t count=read(out_master,bytes+length,sizeof bytes-length);if(count<=0) break;length+=(size_t)count; }
    terminal_equal(in_slave,&in_before,in_flags);terminal_equal(out_slave,&out_before,out_flags);
    /* Exercise the shell's restored canonical Enter translation and echo. */
    assert(write(in_master,"shell\r",6)==6);
    struct pollfd fd={.fd=in_slave,.events=POLLIN};assert(poll(&fd,1,1000)==1);
    char line[32];assert(read(in_slave,line,sizeof line)==6 && !memcmp(line,"shell\n",6));
    close(in_master);close(in_slave);if(split) { close(out_master);close(out_slave); }
    assert(write(1,bytes,length)==(ssize_t)length);return 0;
}
static int outer_job(const char *executable,const char *launch,bool stop,bool queued) {
    struct winsize size={.ws_row=24,.ws_col=80};int master;
    char *args[]={(char *)executable,(char *)launch,NULL};
    pid_t pid=spawn_pty(executable,args,fixture_root(),NULL,&size,&master);assert(pid>0);
    struct termios before,stopped,after;assert(tcgetattr(master,&before)==0);
    char bytes[8192]={0};size_t length=0;int state=0,code=-1;
    for(int tick=0;tick<700;tick++) {
        struct pollfd fd={.fd=master,.events=POLLIN};assert(poll(&fd,1,10)>=0);
        ssize_t count=read(master,bytes+length,sizeof bytes-length-1);
        if(count>0) { length+=(size_t)count;bytes[length]=0; }
        if(!state && strstr(bytes,stop?"\033[>1u":"READY")) {
            if(stop) { assert(kill(pid,SIGTSTP)==0);state=1; }
            else { size.ws_col=100;size.ws_row=40;assert(ioctl(master,TIOCSWINSZ,&size)==0);assert(kill(pid,SIGWINCH)==0);state=2; }
        }
        int status;pid_t result=waitpid(pid,&status,WNOHANG|WUNTRACED);
        assert(result>=0 || errno==EINTR);
        if(result==pid && WIFSTOPPED(status)) {
            assert(state==1 && WSTOPSIG(status)==SIGSTOP);assert(tcgetattr(master,&stopped)==0);
            assert(before.c_iflag==stopped.c_iflag && before.c_oflag==stopped.c_oflag && before.c_lflag==stopped.c_lflag && before.c_cflag==stopped.c_cflag && !memcmp(before.c_cc,stopped.c_cc,sizeof before.c_cc));
            if(queued) assert(write(master,"x",1)==1);
            size.ws_col=100;size.ws_row=40;assert(ioctl(master,TIOCSWINSZ,&size)==0);
            assert(kill(pid,SIGCONT)==0);state=2;
        } else if(result==pid && WIFEXITED(status)) { code=WEXITSTATUS(status);break; }
        else if(result==pid && WIFSIGNALED(status)) { code=128+WTERMSIG(status);break; }
    }
    assert(state==2 && code==23);
    for(;;) { ssize_t count=read(master,bytes+length,sizeof bytes-length-1);if(count<=0) break;length+=(size_t)count; }
    assert(tcgetattr(master,&after)==0);
    assert(before.c_iflag==after.c_iflag && before.c_oflag==after.c_oflag && before.c_lflag==after.c_lflag && before.c_cflag==after.c_cflag && !memcmp(before.c_cc,after.c_cc,sizeof before.c_cc));
    close(master);assert(write(1,bytes,length)==(ssize_t)length);return 0;
}
static int outer_queued(const char *executable,const char *launch,const char *hex,unsigned char key,int expected) {
    int gate[2],master;assert(pipe(gate)==0);
    struct winsize size={.ws_row=24,.ws_col=80};pid_t pid=forkpty(&master,NULL,NULL,&size);assert(pid>=0);
    if(pid==0) {
        close(gate[1]);char go;assert(read(gate[0],&go,1)==1);close(gate[0]);
        char *args[]={(char *)executable,(char *)launch,NULL};execv(executable,args);_exit(125);
    }
    close(gate[0]);struct termios original;assert(tcgetattr(master,&original)==0);original.c_lflag&=~ECHO;assert(tcsetattr(master,TCSANOW,&original)==0);
    assert(strlen(hex)%2==0 && strlen(hex)<=512);
    unsigned char queued[256];size_t queued_length=strlen(hex)/2;
    for(size_t i=0;i<queued_length;i++) { unsigned number;assert(sscanf(hex+2*i,"%2x",&number)==1);queued[i]=(unsigned char)number; }
    assert(write(master,queued,queued_length)==(ssize_t)queued_length);
    assert(write(gate[1],"g",1)==1);close(gate[1]);
    assert(fcntl(master,F_SETFL,fcntl(master,F_GETFL)|O_NONBLOCK)==0);
    char bytes[8192]={0};size_t length=0;bool sent=false;int code=-1;
    for(int tick=0;tick<700;tick++) {
        struct pollfd fd={.fd=master,.events=POLLIN};assert(poll(&fd,1,10)>=0);
        ssize_t count=read(master,bytes+length,sizeof bytes-length-1);
        if(count>0) { length+=(size_t)count;bytes[length]=0; }
        if(!sent && strstr(bytes,"READY")) { assert(write(master,&key,1)==1);sent=true; }
        int status;pid_t result=waitpid(pid,&status,WNOHANG);assert(result>=0 || errno==EINTR);
        if(result==pid && WIFEXITED(status)) { code=WEXITSTATUS(status);break; }
    }
    assert(sent && code==expected);
    for(;;) { ssize_t count=read(master,bytes+length,sizeof bytes-length-1);if(count<=0) break;length+=(size_t)count; }
    close(master);assert(write(1,bytes,length)==(ssize_t)length);return 0;
}
static int backlog_child(void) {
    TerminalSaved saved;assert(terminal_save(&saved) && terminal_raw(&saved));
    int signal_fd=install_signals();assert(signal_fd>=0);
    int record=open("large-input.json",O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);assert(record>=0);
    assert(write(1,"READY\n",6)==6);
    unsigned char received[64],output[8192];memset(output,'a',sizeof output);
    size_t total=0,received_length=0;unsigned signals_seen=0;
    for(unsigned tick=0;tick<10000;tick++) {
        if(take_signal(SIGTERM)) signals_seen++;
        unsigned char ignored[64];while(read(signal_fd,ignored,sizeof ignored)>0) {}
        ssize_t count=read(0,received+received_length,sizeof received-received_length);
        if(count>0) {
            received_length+=(size_t)count;char json[512];size_t used=0;
            json[used++]='[';
            for(size_t i=0;i<received_length;i++) { int n=snprintf(json+used,sizeof json-used,"%s%u",i?",":"",received[i]);assert(n>0);used+=(size_t)n; }
            json[used++]=']';assert(ftruncate(record,0)==0 && lseek(record,0,SEEK_SET)==0 && write(record,json,used)==(ssize_t)used);
        } else assert(count==0 || errno==EAGAIN || errno==EWOULDBLOCK || errno==EINTR);
        if(total<8*1024*1024) {
            size_t length=8*1024*1024-total;if(length>sizeof output) length=sizeof output;
            count=write(1,output,length);
            if(count>0) total+=(size_t)count;else assert(count<0 && (errno==EAGAIN || errno==EWOULDBLOCK || errno==EINTR));
        } else if(signals_seen) {
            assert(signals_seen==1);unsigned char bytes[16];Queue tail={.bytes=bytes,.capacity=sizeof bytes};
            assert(queue_add(&tail,(const unsigned char *)"SIGTERM:1",9));
            while(tail.length) { assert(queue_flush(&tail,1));struct pollfd fd={.fd=1,.events=POLLOUT};assert(poll(&fd,1,100)>=0); }
            close(record);close_signals();return 0;
        }
        struct pollfd fds[]={{.fd=0,.events=POLLIN},{.fd=total<8*1024*1024?1:-1,.events=POLLOUT},{.fd=signal_fd,.events=POLLIN}};
        int ready=poll(fds,3,10);assert(ready>=0 || errno==EINTR);
    }
    return 124;
}

/* This executable is a fixture, never linked into the production relay. */
int main(int argc,char **argv) {
    const char *program=strrchr(argv[0],'/');program=program?program+1:argv[0];
    if(!strcmp(program,"uname")) {
        assert(argc==2);
        if(!strcmp(argv[1],"-s")) { const char *os=getenv("PTY_TEST_OS");puts(os?os:"Unsupported");return 0; }
        if(!strcmp(argv[1],"-m")) { puts("testarch");return 0; }
        return 1;
    }
    if(!strcmp(program,"cc")) {
        if(argc==2 && !strcmp(argv[1],"--version")) { puts("fixture compiler identity");return 0; }
        return 42;
    }
    if(argc==2 && !strcmp(argv[1],"--output-raw")) {
        struct termios term;assert(tcgetattr(1,&term)==0);term.c_oflag&=~OPOST;assert(tcsetattr(1,TCSANOW,&term)==0);return 0;
    }
    if(argc==2 && !strcmp(argv[1],"--backlog-child")) return backlog_child();
    if(argc==4 && !strcmp(argv[1],"--outer-relay")) return outer_relay(argv[2],argv[3],80,24);
    if(argc==7 && !strcmp(argv[1],"--outer-restore")) return outer_restore(argv[2],argv[3],argv[4],!strcmp(argv[5],"split"),atoi(argv[6]),0);
    if(argc==6 && !strcmp(argv[1],"--outer-signal")) { int sig=atoi(argv[5]);return outer_restore(argv[2],argv[3],"production",!strcmp(argv[4],"split"),128+sig,sig); }
    if(argc==4 && !strcmp(argv[1],"--outer-job")) return outer_job(argv[2],argv[3],true,false);
    if(argc==4 && !strcmp(argv[1],"--outer-job-locked")) return outer_job(argv[2],argv[3],true,true);
    if(argc==4 && !strcmp(argv[1],"--outer-resize")) return outer_job(argv[2],argv[3],false,false);
    if(argc==5 && !strcmp(argv[1],"--outer-queued")) return outer_queued(argv[2],argv[3],argv[4],'x',0);
    if(argc==4 && !strcmp(argv[1],"--outer-ctrl-c")) return outer_queued(argv[2],argv[3],"",3,130);
    if(argc==6 && !strcmp(argv[1],"--outer-relay-size")) return outer_relay(argv[2],argv[3],(unsigned)strtoul(argv[4],NULL,10),(unsigned)strtoul(argv[5],NULL,10));
    if(argc==3 && !strncmp(argv[1],"--capture-",10)) return capture_probe(argv[2],argv[1]);
    if((argc==2 || argc==3) && !strcmp(argv[1],"--raw-probe")) return raw_probe(argc==3?argv[2]:NULL);
    if((argc==2 || argc==3) && !strcmp(argv[1],"--terminal")) return terminal_probe(argv[0],argc==3?argv[2]:NULL);
    if(argc==3 && !strcmp(argv[1],"--mode")) {
        unsigned char reset[1024];size_t length=mode_probe(argv[2],reset,sizeof reset);
        assert(write(1,reset,length)==(ssize_t)length);return 0;
    }
    if(argc==3 && !strcmp(argv[1],"--files")) { files_probe(argv[2]);return 0; }
    assert(argc==4);
    queue_probe();
    mode_limits();
    struct winsize size={.ws_row=24,.ws_col=80};int master=-1;
    char *args[]={argv[1],argv[2],argv[3],"공백 있는 인자","quote\"inside","trailing\\","","한글",NULL};
    pid_t pid=spawn_pty(argv[1],args,fixture_root(),NULL,&size,&master);
    assert(pid>0 && master>=0);
    unsigned char bytes[16384];size_t length=0;int code=-1;
    for(int tick=0;tick<80;tick++) {
        struct pollfd fd={.fd=master,.events=POLLIN};assert(poll(&fd,1,100)>=0);
        if(fd.revents&(POLLIN|POLLHUP)) {
            ssize_t count=read(master,bytes+length,sizeof bytes-length);
            if(count>0) length+=(size_t)count;
            else if(count<0) assert(errno==EIO || errno==EAGAIN || errno==EINTR);
        }
        int reaped=reap_child(pid,&code);assert(reaped>=0);
        if(reaped) {
            for(;;) { ssize_t count=read(master,bytes+length,sizeof bytes-length);if(count<=0) break;length+=(size_t)count; }
            break;
        }
    }
    assert(code==23);assert(close(master)==0);
    assert(write(1,bytes,length)==(ssize_t)length);
    /* exec/chdir errors must return only after waitpid has reaped the child. */
    char *bad_args[]={"/no-such-pty-executable",NULL};
    assert(spawn_pty(bad_args[0],bad_args,fixture_root(),NULL,&size,&master)<0 && master==-1);
    assert(spawn_pty(argv[1],args,"/no-such-pty-cwd",NULL,&size,&master)<0 && master==-1);
    assert(owner_alive(getpid())==OWNER_ALIVE);
    PlatformOps ops=PLATFORM_DEFAULTS;ops.forkpty=fail_forkpty;
    assert(spawn_pty_with(argv[1],args,fixture_root(),NULL,&size,&master,&ops)<0 && master==-1);
    pid_t interrupted=fork();assert(interrupted>=0);if(!interrupted) _exit(23);
    ops=PLATFORM_DEFAULTS;ops.waitpid=interrupt_waitpid;code=-1;
    for(int tries=0;tries<50;tries++) { int result=reap_child_with(interrupted,&code,&ops);assert(result>=0);if(result) break;poll(NULL,0,10); }
    assert(code==23 && interrupted_waits>=2);assert(reap_child_with(interrupted,&code,&ops)<0 && errno==ECHILD);
    return 0;
}
